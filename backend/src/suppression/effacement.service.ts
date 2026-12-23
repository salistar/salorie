import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { FieldValue } from 'firebase-admin/firestore';
import { Connection } from 'mongoose';
import { FirebaseService } from '../firebase.service';
import { StravaService } from '../strava/strava.service';
import { IdentiteService } from './identite.service';

/**
 * Efface réellement un compte. Contrairement à `AccountService.deleteAccount`,
 * AUCUNE erreur n'est avalée : chaque étape ratée est nommée à l'appelant, qui
 * recommencera. Toutes les étapes sont donc rejouables sans dommage.
 *
 * Les champs d'identité ci-dessous ont été relevés dans le code qui ÉCRIT ces
 * documents (lib/*.ts et firestore.rules), pas repris de la version existante.
 */
@Injectable()
export class EffacementService {
  constructor(
    private fb: FirebaseService,
    private strava: StravaService,
    private identite: IdentiteService,
    @InjectConnection() private mongo: Connection,
  ) {}

  /** Rend les noms des étapes en échec ; tableau vide = compte entièrement effacé. */
  async effacer(email: string, identiteClerk?: string): Promise<string[]> {
    const id = String(email || '').trim().toLowerCase();
    if (!id) return ['identifiant'];
    const echecs: string[] = [];
    const etape = async (nom: string, f: () => Promise<unknown>) => {
      try { await f(); } catch { echecs.push(nom); }
    };

    // L'identité d'abord : plus de connexion, donc plus de données réécrites pendant l'effacement.
    if (identiteClerk) await etape('clerk', () => this.identite.supprimerClerk(identiteClerk));
    await etape('firebase_auth', () => this.identite.supprimerFirebase(id));
    await etape('strava', () => this.strava.delier(id));

    // ── Contenus possédés : supprimés ──
    for (const [col, champ] of [
      ['marketplace_listings', 'ownerUid'], ['kudos', 'fromId'], ['kudos', 'ownerDocId'],
      ['reports', 'reporterId'], ['sport_matches', 'hostUid'], ['sport_reservations', 'uid'],
      ['referrals', 'ownerUid'], ['families', 'ownerUid'],
    ]) {
      await etape(`${col}.${champ}`, () => this.pourChaque(col, champ, '==', id, (lot, ref) => lot.delete(ref)));
    }
    await etape('referrals_claims', () => this.fb.db().collection('referrals_claims').doc(id).delete());
    await etape('public_profiles', () => this.fb.db().collection('public_profiles').doc(id).delete());

    // ── Lignes personnelles rangées sous un parent partagé ──
    for (const [col, sous] of [
      ['races', 'participants'], ['challenges', 'participants'], ['city_challenges', 'contrib'], ['leagues', 'members'],
    ]) await etape(`${col}/${sous}`, () => this.lignesSousParent(col, sous, id));

    // ── Contenus partagés avec d'autres : anonymisés, l'auteur disparaît ──
    const anonymiser: [string, string, Record<string, unknown>][] = [
      ['community_routes', 'authorId', { authorId: '', authorName: '' }],
      ['custom_products', 'createdBy', { createdBy: null }],
      ['sport_fields', 'ownerUid', { ownerUid: '' }],
      ['races', 'createdBy', { createdBy: '', createdByName: '' }],
      ['feature_requests', 'userId', { userId: '', userName: '' }],
      ['reports', 'targetOwner', { targetOwner: '' }],
      ['referrals_claims', 'ownerUid', { ownerUid: '' }],
    ];
    for (const [col, champ, valeurs] of anonymiser) {
      await etape(`${col}.${champ}`, () => this.pourChaque(col, champ, '==', id, (lot, ref) => lot.update(ref, valeurs)));
    }

    // ── Listes où l'e-mail figure chez les autres ──
    for (const [col, champ] of [
      ['sport_matches', 'participants'], ['feature_requests', 'upvotes'],
      ['users', 'friends'], ['users', 'friend_requests'], ['users', 'friend_pending'],
    ]) {
      await etape(`${col}.${champ}`, () => this.pourChaque(col, champ, 'array-contains', id,
        (lot, ref) => lot.update(ref, { [champ]: FieldValue.arrayRemove(id) })));
    }
    // Avant le document utilisateur : `familyId` n'est connu que de lui.
    await etape('families.members', () => this.quitterFamille(id));

    // ── Le document utilisateur, seulement si rien n'a échoué AVANT lui ──
    // Il porte les liens dont un nouvel essai aura besoin.
    if (!echecs.length) {
      await etape('users', () => this.fb.db().recursiveDelete(this.fb.db().collection('users').doc(id)));
    }

    // ── Mongo APRÈS Firestore : le miroir se reconstruit depuis `users` ──
    if (echecs.length) return [...echecs, 'mongo_reporte'];
    for (const [modele, champ] of [
      ['RaceParticipant', 'userId'], ['Medal', 'userId'], ['Membership', 'userId'], ['MirrorEvent', 'userId'],
      ['MirrorUser', 'userId'], ['FeatureStore', 'userId'], ['OutboxItem', 'userId'], ['RaceChatMessage', 'uid'],
      ['RaceChatMute', 'uid'], ['Publication', 'uid'], ['GroupeAmis', 'uid'], ['Invite', 'email'],
    ]) await etape(`mongo.${modele}`, () => this.mongo.model(modele).deleteMany({ [champ]: id }));
    await etape('mongo.GroupeAmis.membres', () => this.mongo.model('GroupeAmis').updateMany({ membres: id }, { $pull: { membres: id } }));
    await etape('mongo.Invite.usedBy', () => this.mongo.model('Invite').updateMany({ usedBy: id }, { $set: { usedBy: 'compte-supprime' } }));
    await etape('mongo.Membership.coach', () => this.mongo.model('Membership').updateMany({ coachUserId: id }, { $unset: { coachUserId: 1 } }));
    await etape('mongo.Invite.coach', () => this.mongo.model('Invite').updateMany({ coachUserId: id }, { $unset: { coachUserId: 1 } }));
    // L'organisation appartient aussi à ses membres : elle reste, sans son propriétaire.
    await etape('mongo.Organization', () => this.mongo.model('Organization').updateMany({ ownerUserId: id }, { $unset: { ownerUserId: 1 } }));
    return echecs;
  }

  /** Applique `action` à chaque document trouvé, par lots (limite Firestore : 500). */
  private async pourChaque(
    col: string, champ: string, op: '==' | 'array-contains', valeur: string,
    action: (lot: FirebaseFirestore.WriteBatch, ref: FirebaseFirestore.DocumentReference) => unknown,
  ) {
    const db = this.fb.db();
    const { docs } = await db.collection(col).where(champ, op, valeur).get();
    for (let i = 0; i < docs.length; i += 400) {
      const lot = db.batch();
      for (const d of docs.slice(i, i + 400)) action(lot, d.ref);
      await lot.commit();
    }
  }

  private async lignesSousParent(col: string, sous: string, id: string) {
    const db = this.fb.db();
    // `listDocuments` rend aussi les parents « fantômes » (leagues/{semaine} n'est jamais créé).
    const parents = await db.collection(col).listDocuments();
    for (let i = 0; i < parents.length; i += 400) {
      const lot = db.batch();
      for (const p of parents.slice(i, i + 400)) lot.delete(p.collection(sous).doc(id));
      await lot.commit();
    }
  }

  private async quitterFamille(id: string) {
    const db = this.fb.db();
    const familyId = (await db.collection('users').doc(id).get()).data()?.familyId;
    if (!familyId) return;
    const ref = db.collection('families').doc(String(familyId));
    // Transaction : un autre membre peut rejoindre le foyer au même instant.
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const membres: any[] = snap.data()?.members || [];
      tx.update(ref, { members: membres.filter((m) => m?.uid !== id && String(m?.email || '').toLowerCase() !== id) });
    });
  }
}
