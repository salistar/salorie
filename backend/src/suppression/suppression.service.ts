import {
  BadRequestException, HttpException, HttpStatus, Injectable, Logger,
  ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import * as Sentry from '@sentry/nestjs';
import { createHash } from 'crypto';
import { Model } from 'mongoose';
import { RedisService } from '../redis.service';
import { Courriel, ServiceCourriel } from './courriel';
import { EffacementService } from './effacement.service';
import { IdentiteService } from './identite.service';
import { ActionJeton, creerJeton, lireJeton, secretJeton } from './jeton';
import { DemandeSuppression } from './suppression.schemas';

const HEURE = 3_600_000;
const JOUR = 24 * HEURE;
export const DELAI_GRACE_MS = 30 * JOUR;
export const VALIDITE_CONFIRMATION_MS = 48 * HEURE;
const VERROU_MS = 30 * 60_000;
const MAX_PAR_ADRESSE = 3;  // par heure
// Le site appelle depuis SON serveur : tous ses visiteurs partagent une même IP.
const MAX_PAR_IP = 60;      // par heure

/** Même forme que `AccountDeletionStatus` dans salorie-nutrition-web/lib/types/settings.ts. */
export interface EtatDemande {
  demandeLe: string;
  scope: string;
  suppressionEffectiveLe: string;
  annulable: boolean;
}

export type Resultat =
  | { etat: 'invalide' | 'trop_tard' | 'annulee' }
  | { etat: 'a_confirmer' }
  | { etat: 'confirmee'; suppressionEffectiveLe: Date };

/** Borne une attente. Le site coupe à 10 s : la somme des étapes doit rester en dessous. */
export async function avecDelai<T>(p: PromiseLike<T>, ms: number, quoi: string): Promise<T> {
  let t: NodeJS.Timeout;
  const limite = new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`${quoi} : délai dépassé`)), ms); });
  try { return await Promise.race([p, limite]); } finally { clearTimeout(t!); }
}

@Injectable()
export class SuppressionService {
  private readonly log = new Logger('SuppressionCompte');

  constructor(
    @InjectModel(DemandeSuppression.name) private demandes: Model<DemandeSuppression>,
    private redis: RedisService,
    private courriel: ServiceCourriel,
    private identite: IdentiteService,
    private effacement: EffacementService,
  ) {}

  // ── 1. La demande publique ─────────────────────────────────────────────────

  async demander(corps: any, ip: string): Promise<EtatDemande> {
    const { email, motif } = this.valider(corps);
    const secret = secretJeton();
    if (!secret || !this.courriel.estConfigure() || !this.identite.estConfigure()) {
      this.log.error('Demande refusée : configuration incomplète (SUPPRESSION_SECRET, e-mail, CLERK_SECRET_KEY ou Firebase)');
      throw this.indisponible();
    }
    await this.limiter(email, ip);

    let id: string | undefined;
    try {
      // Cherché pour TOUT LE MONDE : même travail, même réponse, compte ou non.
      const compte = await avecDelai(this.identite.chercher(email), 2300, 'recherche du compte');
      const demandeLe = new Date();
      const d = await avecDelai(this.demandes.create({
        email, motif, scope: 'salorie_id_complet', statut: 'envoi', demandeLe,
        identiteClerk: compte.identiteClerk,
        suppressionEffectiveLe: new Date(demandeLe.getTime() + DELAI_GRACE_MS),
        expireAt: new Date(demandeLe.getTime() + 7 * JOUR),
      }), 1200, 'enregistrement');
      id = String(d._id);

      // Un e-mail part dans les deux cas. N'écrire qu'aux comptes existants les
      // révélerait dès que l'envoi échoue : erreur pour eux, succès pour les autres.
      const message = compte.existe ? this.messageConfirmation(email, id, demandeLe, secret) : this.messageSansCompte(email);
      await avecDelai(this.courriel.envoyer(message), 3200, 'envoi de l’e-mail');

      const r = await avecDelai(this.demandes.updateOne(
        { _id: id, statut: 'envoi' },
        { $set: { statut: compte.existe ? 'attente_confirmation' : 'sans_compte' } },
      ).exec(), 1200, 'enregistrement');
      if (r.modifiedCount !== 1) throw new Error('demande introuvable après envoi');

      return {
        demandeLe: d.demandeLe.toISOString(),
        scope: d.scope,
        suppressionEffectiveLe: d.suppressionEffectiveLe.toISOString(),
        annulable: true,
      };
    } catch (e) {
      // On annonce un échec : le lien, s'il arrive malgré tout, ne doit rien déclencher.
      if (id) {
        void this.demandes.updateOne({ _id: id, statut: { $in: ['envoi', 'attente_confirmation'] } }, { $set: { statut: 'echec_envoi' } })
          .exec().catch(() => undefined);
      }
      this.signaler('Demande de suppression non enregistrée', e);
      throw this.indisponible();
    }
  }

  private valider(corps: any): { email: string; motif?: string } {
    const { scope, motif, confirmationEmail } = corps && typeof corps === 'object' ? corps : ({} as any);
    if (scope !== 'salorie_id_complet' && scope !== 'nutrition_uniquement') throw new BadRequestException('scope invalide');
    const email = typeof confirmationEmail === 'string' ? confirmationEmail.trim().toLowerCase() : '';
    // `/` et `,` exclus : l'adresse devient un identifiant de document et un destinataire unique.
    if (email.length > 254 || !/^[^\s@/,;<>"]+@[^\s@/,;<>"]+\.[^\s@/,;<>"]+$/.test(email)) {
      throw new BadRequestException('confirmationEmail invalide');
    }
    if (motif != null && (typeof motif !== 'string' || motif.length > 1000)) throw new BadRequestException('motif invalide');
    if (scope === 'nutrition_uniquement') {
      // Un compte = un seul document où repas, sport et santé sont mêlés : impossible d'isoler
      // Nutrition. On refuse, plutôt que d'effacer davantage que ce qui a été demandé.
      throw new UnprocessableEntityException('La suppression limitée à Nutrition n’est pas disponible : seul le compte complet peut être supprimé.');
    }
    return { email, motif: motif?.trim() || undefined };
  }

  private async limiter(email: string, ip: string) {
    const h = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 32);
    // La fenêtre est dans la clé : une expiration non posée ne bloque pas une adresse pour toujours.
    const f = Math.floor(Date.now() / HEURE);
    const compter = (cle: string) => avecDelai(this.redis.incr(cle, 3600), 700, 'limitation de débit').catch(() => null);
    const [parAdresse, parIp] = await Promise.all([
      compter(`suppr:adr:${h(email)}:${f}`), compter(`suppr:ip:${h(ip)}:${f}`),
    ]);
    // Fermé si Redis manque : cette route écrit à des adresses tierces, sans compteur elle servirait à spammer.
    if (parAdresse === null || parIp === null) {
      this.log.error('Demande refusée : Redis indisponible, débit non vérifiable');
      throw this.indisponible();
    }
    if (parAdresse > MAX_PAR_ADRESSE || parIp > MAX_PAR_IP) {
      throw new HttpException('Trop de demandes, réessayez dans une heure.', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private indisponible() {
    return new ServiceUnavailableException('Votre demande n’a pas été enregistrée. Écrivez à support@salorie.com.');
  }

  private messageConfirmation(a: string, id: string, demandeLe: Date, secret: string): Courriel {
    const base = String(process.env.API_PUBLIC_URL || 'https://api.salorie.com').replace(/\/+$/, '');
    const lien = (action: ActionJeton, expire: number) =>
      `${base}/api/v1/public/nutrition/supprimer-compte/${action}?jeton=${creerJeton(id, action, new Date(expire), secret)}`;
    const t = demandeLe.getTime();
    const confirmer = lien('confirmer', t + VALIDITE_CONFIRMATION_MS);
    const annuler = lien('annuler', t + VALIDITE_CONFIRMATION_MS + DELAI_GRACE_MS);
    return {
      a,
      sujet: 'Confirmez la suppression de votre compte Salorie',
      texte: `Nous avons reçu une demande de suppression du compte Salorie lié à cette adresse.\n\n`
        + `Pour la confirmer, ouvrez ce lien dans les 48 heures :\n${confirmer}\n\n`
        + `Le compte et ses données seront supprimés 30 jours après votre confirmation.\n`
        + `Conservez cet e-mail : ce second lien annule la demande pendant tout ce délai :\n${annuler}\n\n`
        + `Vous n'êtes pas à l'origine de cette demande ? Ne faites rien : sans confirmation, rien n'est supprimé.`,
      html: `<p>Nous avons reçu une demande de suppression du compte Salorie lié à cette adresse.</p>`
        + `<p><a href="${confirmer}">Confirmer la suppression</a> (lien valable 48 heures)</p>`
        + `<p>Le compte et ses données seront supprimés 30 jours après votre confirmation.</p>`
        + `<p>Conservez cet e-mail : pendant tout ce délai, vous pouvez <a href="${annuler}">annuler la demande</a>.</p>`
        + `<p>Vous n'êtes pas à l'origine de cette demande ? Ne faites rien : sans confirmation, rien n'est supprimé.</p>`,
    };
  }

  private messageSansCompte(a: string): Courriel {
    const texte = `Une demande de suppression de compte Salorie a été faite avec cette adresse, `
      + `mais l'application Salorie n'a aucun compte dont elle est l'adresse principale. Rien ne sera supprimé.`;
    const suite = `Si vous avez un compte sous une autre adresse, refaites la demande avec celle-ci. `
      + `Si vous utilisez un autre service Salorie, écrivez à support@salorie.com depuis cette adresse.`;
    return { a, sujet: 'Votre demande de suppression Salorie', texte: `${texte}\n\n${suite}`, html: `<p>${texte}</p><p>${suite}</p>` };
  }

  // ── 2. Les liens de l'e-mail ───────────────────────────────────────────────

  /** Lecture seule : les messageries ouvrent les liens d'elles-mêmes, un GET ne doit rien décider. */
  async consulter(jeton: unknown, action: ActionJeton): Promise<Resultat> {
    const id = lireJeton(jeton, action, secretJeton());
    const d = id ? await this.demandes.findById(id).lean() : null;
    if (!d) return { etat: 'invalide' };
    if (d.statut === 'annulee') return { etat: 'annulee' };
    if (['en_cours', 'echec', 'executee'].includes(d.statut)) return { etat: 'trop_tard' };
    if (action === 'confirmer' && d.statut === 'confirmee') return { etat: 'confirmee', suppressionEffectiveLe: d.suppressionEffectiveLe };
    if (d.statut === 'attente_confirmation' || d.statut === 'confirmee') return { etat: 'a_confirmer' };
    return { etat: 'invalide' };
  }

  async confirmer(jeton: unknown): Promise<Resultat> {
    const id = lireJeton(jeton, 'confirmer', secretJeton());
    if (!id) return { etat: 'invalide' };
    const maintenant = new Date();
    // Atomique : un double clic ne repousse pas l'échéance. `expireAt` est retiré,
    // sinon Mongo effacerait la demande avant son exécution.
    const d = await this.demandes.findOneAndUpdate(
      { _id: id, statut: 'attente_confirmation' },
      {
        $set: { statut: 'confirmee', confirmeeLe: maintenant, suppressionEffectiveLe: new Date(maintenant.getTime() + DELAI_GRACE_MS) },
        $unset: { expireAt: 1 },
      },
      { new: true },
    ).lean();
    if (d) return { etat: 'confirmee', suppressionEffectiveLe: d.suppressionEffectiveLe };
    return this.consulter(jeton, 'confirmer');
  }

  async annuler(jeton: unknown): Promise<Resultat> {
    const id = lireJeton(jeton, 'annuler', secretJeton());
    if (!id) return { etat: 'invalide' };
    const d = await this.demandes.findById(id).lean();
    if (!d) return { etat: 'invalide' };
    if (d.email) {
      // Par adresse : si deux demandes ont été confirmées, annuler doit vraiment tout arrêter.
      await this.demandes.updateMany(
        { email: d.email, statut: { $in: ['attente_confirmation', 'confirmee'] } },
        { $set: { statut: 'annulee', expireAt: new Date(Date.now() + 30 * JOUR) } },
      );
      const encours = await this.demandes.exists({ email: d.email, statut: { $in: ['en_cours', 'echec'] } });
      if (encours) return { etat: 'trop_tard' };
    }
    return this.consulter(jeton, 'annuler');
  }

  // ── 3. L'exécution après 30 jours ──────────────────────────────────────────

  /** À :15, à l'écart du miroir Firestore→Mongo (:00 et :30) qui recopierait ce qu'on efface. */
  @Cron('15 * * * *')
  async executerEcheances(max = 50): Promise<{ executees: number; echecs: number; abandonnees: number }> {
    const bilan = { executees: 0, echecs: 0, abandonnees: 0 };
    for (let i = 0; i < max; i++) {
      let d: any;
      try { d = await this.reserver(); } catch (e) { this.signaler('Suppressions différées : base injoignable', e); break; }
      if (!d) break;
      try { bilan[await this.executer(d)]++; }
      catch (e) {
        // Reprise automatique à la fin du verrou.
        bilan.echecs++;
        this.signaler(`Suppression ${d._id} interrompue`, e);
      }
    }
    return bilan;
  }

  /** Réserve UNE demande échue. Reprend aussi celles qu'un arrêt a laissées `en_cours`. */
  private reserver() {
    const maintenant = new Date();
    return this.demandes.findOneAndUpdate(
      {
        suppressionEffectiveLe: { $lte: maintenant },
        $or: [{ statut: 'confirmee' }, { statut: { $in: ['en_cours', 'echec'] }, reprendreApres: { $lte: maintenant } }],
      },
      { $set: { statut: 'en_cours', reprendreApres: new Date(maintenant.getTime() + VERROU_MS) }, $inc: { tentatives: 1 } },
      { new: true, sort: { suppressionEffectiveLe: 1 } },
    ).lean();
  }

  private async executer(d: any): Promise<'executees' | 'echecs' | 'abandonnees'> {
    let echecs: string[];
    try {
      const actuelle = await this.identite.identiteClerk(d.email);
      if (actuelle && actuelle !== d.identiteClerk) {
        // Compte recréé depuis la demande : la confirmation ne portait pas sur lui.
        await this.demandes.updateOne({ _id: d._id }, { $set: { statut: 'abandonnee', expireAt: new Date(Date.now() + 90 * JOUR) } });
        this.signaler(`Suppression ${d._id} abandonnée : compte recréé, à vérifier à la main`);
        return 'abandonnees';
      }
      echecs = await this.effacement.effacer(d.email, d.identiteClerk);
    } catch { echecs = ['identite']; }

    if (echecs.length) {
      // Toutes les heures, puis chaque jour : on n'abandonne jamais une suppression due.
      const attente = d.tentatives < 5 ? VERROU_MS : JOUR;
      await this.demandes.updateOne({ _id: d._id }, {
        $set: { statut: 'echec', etapesEnEchec: echecs, reprendreApres: new Date(Date.now() + attente) },
      });
      this.signaler(`Suppression ${d._id} incomplète (essai ${d.tentatives}) : ${echecs.join(', ')}`);
      return 'echecs';
    }

    // Toutes les demandes ouvertes de cette adresse : une seconde confirmation
    // effacerait sinon un compte recréé plus tard. Reste une preuve sans e-mail.
    await this.demandes.updateMany(
      { $or: [{ _id: d._id }, { email: d.email, statut: { $in: ['attente_confirmation', 'confirmee', 'echec'] } }] },
      {
        $set: { statut: 'executee', executeeLe: new Date(), etapesEnEchec: [], expireAt: new Date(Date.now() + 365 * JOUR) },
        $unset: { email: 1, motif: 1, identiteClerk: 1, reprendreApres: 1 },
      },
    );
    this.log.log(`Suppression ${d._id} exécutée`);
    return 'executees';
  }

  /** Journal + Sentry (qui masque les e-mails). Seul le type d'erreur est journalisé ici. */
  private signaler(message: string, e?: unknown) {
    const err = e instanceof Error ? e : undefined;
    this.log.error(err ? `${message} — ${err.name}: ${err.message.replace(/\S+@\S+/g, '[courriel]')}` : message);
    if (err) Sentry.captureException(err, { extra: { contexte: message } });
    else Sentry.captureMessage(message, 'error');
  }
}
