import { Injectable } from '@nestjs/common';

export interface Courriel { a: string; sujet: string; texte: string; html: string }

/** Contrat : `envoyer` ne se résout QUE si le fournisseur a accepté le message. */
export abstract class ServiceCourriel {
  abstract estConfigure(): boolean;
  abstract envoyer(c: Courriel): Promise<void>;
}

/**
 * Envoi par Brevo (POST /v3/smtp/email). L'expéditeur doit être validé dans Brevo
 * et son domaine authentifié (SPF/DKIM), sinon l'envoi est refusé ou finit en spam.
 */
@Injectable()
export class CourrielBrevo extends ServiceCourriel {
  private cle() { return String(process.env.BREVO_API_KEY || '').trim(); }

  estConfigure() { return !!this.cle(); }

  async envoyer(c: Courriel): Promise<void> {
    if (!this.cle()) throw new Error('BREVO_API_KEY absente');
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': this.cle(), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: 'Salorie', email: String(process.env.COURRIEL_EXPEDITEUR || '').trim() || 'support@salorie.com' },
        to: [{ email: c.a }],
        subject: c.sujet,
        textContent: c.texte,
        htmlContent: c.html,
      }),
      // Sous la borne de l'appelant (3,2 s) : la requête est coupée, pas seulement ignorée.
      signal: AbortSignal.timeout(3000),
    });
    const corps: any = await r.json().catch(() => null);
    // Le `code` seul : le message de Brevo peut recopier l'adresse du destinataire.
    if (!r.ok) throw new Error(`Brevo ${r.status} ${String(corps?.code || '').replace(/[^\w-]/g, '').slice(0, 40)}`.trim());
    if (!corps?.messageId) throw new Error('Brevo : envoi non confirmé');
  }
}
