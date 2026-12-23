import { createHmac, timingSafeEqual } from 'crypto';

export type ActionJeton = 'confirmer' | 'annuler';
export const LONGUEUR_MIN_SECRET = 32;

/** Vide si absent ou trop court : l'appelant échoue alors FERMÉ. */
export const secretJeton = (): string => {
  const s = String(process.env.SUPPRESSION_SECRET || '').trim();
  return s.length >= LONGUEUR_MIN_SECRET ? s : '';
};

const signer = (charge: string, secret: string) =>
  createHmac('sha256', secret).update(`suppression-compte:${charge}`).digest();

export function creerJeton(id: string, action: ActionJeton, expireLe: Date, secret: string): string {
  const charge = Buffer.from(JSON.stringify({ id, action, exp: expireLe.getTime() })).toString('base64url');
  return `${charge}.${signer(charge, secret).toString('base64url')}`;
}

/** Rend l'identifiant de la demande, ou null si le jeton est faux, expiré ou prévu pour l'autre action. */
export function lireJeton(jeton: unknown, action: ActionJeton, secret: string, maintenant = Date.now()): string | null {
  if (!secret || typeof jeton !== 'string' || jeton.length > 1000) return null;
  const [charge, signature, reste] = jeton.split('.');
  if (!charge || !signature || reste !== undefined) return null;
  const recue = Buffer.from(signature, 'base64url');
  const attendue = signer(charge, secret);
  if (recue.length !== attendue.length || !timingSafeEqual(recue, attendue)) return null;
  try {
    const d = JSON.parse(Buffer.from(charge, 'base64url').toString('utf8'));
    if (d?.action !== action || !(Number(d.exp) > maintenant)) return null;
    return /^[a-f0-9]{24}$/.test(String(d.id)) ? String(d.id) : null;
  } catch { return null; }
}
