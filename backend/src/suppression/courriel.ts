import { Injectable } from '@nestjs/common';

export interface Courriel { a: string; sujet: string; texte: string; html: string }

/**
 * Envoi d'e-mails sortants. AUCUN fournisseur n'est encore choisi : le backend ne
 * sait que RECEVOIR (support-mail). Pour en brancher un, écrire une classe qui
 * étend celle-ci et la déclarer dans app.module.ts à la place de `CourrielNonConfigure`.
 *
 * Contrat : `envoyer` ne se résout QUE si le fournisseur a accepté le message.
 */
export abstract class ServiceCourriel {
  abstract estConfigure(): boolean;
  abstract envoyer(c: Courriel): Promise<void>;
}

@Injectable()
export class CourrielNonConfigure extends ServiceCourriel {
  estConfigure() { return false; }
  async envoyer(): Promise<void> { throw new Error('Aucun fournisseur e-mail configuré'); }
}
