import { Injectable } from '@nestjs/common';
import { FirebaseService } from '../firebase.service';

const CLERK = 'https://api.clerk.com/v1';

export interface CompteTrouve { existe: boolean; identiteClerk?: string }

/**
 * Retrouve et supprime l'IDENTITÉ d'un compte : Clerk (connexion) et Firebase Auth
 * (uid = e-mail, posé par server/firebase-token).
 *
 * ⚠ NE COUVRE PAS Keycloak (auth.salorie.com), avec lequel se connecte le site
 * Nutrition : ce sont d'autres comptes, dans une autre base, hors de portée d'ici.
 */
@Injectable()
export class IdentiteService {
  constructor(private fb: FirebaseService) {}

  private cle() { return String(process.env.CLERK_SECRET_KEY || '').trim(); }

  /** Sans clé Clerk, on effacerait les données en laissant la connexion : refus d'emblée. */
  estConfigure(): boolean { return !!this.cle() && !!process.env.FIREBASE_SERVICE_ACCOUNT; }

  private async clerk(chemin: string, method: 'GET' | 'DELETE'): Promise<Response> {
    if (!this.cle()) throw new Error('CLERK_SECRET_KEY absente');
    return fetch(`${CLERK}${chemin}`, {
      method,
      headers: { Authorization: `Bearer ${this.cle()}` },
      signal: AbortSignal.timeout(method === 'GET' ? 2200 : 10_000),
    });
  }

  /** Identifiant Clerk dont `email` est l'adresse PRINCIPALE (c'est elle qui devient l'uid). */
  async identiteClerk(email: string): Promise<string | undefined> {
    const r = await this.clerk(`/users?email_address=${encodeURIComponent(email)}&limit=10`, 'GET');
    if (!r.ok) throw new Error(`Clerk ${r.status}`);
    const liste = await r.json();
    if (!Array.isArray(liste)) throw new Error('Clerk : réponse inattendue');
    return liste.find((u: any) => (u?.email_addresses || []).some(
      (e: any) => e?.id === u.primary_email_address_id && String(e?.email_address).trim().toLowerCase() === email,
    ))?.id;
  }

  /** Lève si une source ne répond pas : « introuvable » et « injoignable » ne se confondent jamais. */
  async chercher(email: string): Promise<CompteTrouve> {
    const [identiteClerk, doc] = await Promise.all([
      this.identiteClerk(email),
      this.fb.db().collection('users').doc(email).get(),
    ]);
    return { existe: !!identiteClerk || doc.exists, identiteClerk };
  }

  async supprimerClerk(id: string): Promise<void> {
    const r = await this.clerk(`/users/${encodeURIComponent(id)}`, 'DELETE');
    if (!r.ok && r.status !== 404) throw new Error(`Clerk ${r.status}`);
  }

  async supprimerFirebase(email: string): Promise<void> {
    try { await this.fb.auth().deleteUser(email); }
    catch (e: any) { if (e?.code !== 'auth/user-not-found') throw e; }
  }
}
