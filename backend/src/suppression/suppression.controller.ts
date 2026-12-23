import { Body, Controller, Get, Header, HttpCode, Post, Query, Req } from '@nestjs/common';
import { ActionJeton } from './jeton';
import { Resultat, SuppressionService } from './suppression.service';

/**
 * Suppression de compte SANS connexion (exigence Google Play), appelée par
 * https://nutrition.salorie.com/nutrition/supprimer-compte. Publique par nécessité :
 * c'est le lien reçu par e-mail qui prouve l'identité.
 *
 * Le backend n'a pas de préfixe global : `/api/v1` est donc écrit ici en toutes lettres.
 */
@Controller('api/v1/public/nutrition/supprimer-compte')
export class SuppressionController {
  constructor(private svc: SuppressionService) {}

  @Post()
  @HttpCode(202)
  demander(@Body() corps: any, @Req() req: any) {
    // Dernier maillon = l'adresse vue par Caddy ; les précédents sont fournis par le client.
    const relais = String(req?.headers?.['x-forwarded-for'] || '').split(',').pop()!.trim();
    return this.svc.demander(corps, relais || req?.socket?.remoteAddress || 'inconnue');
  }

  @Get('confirmer') @EnTetesPage()
  async voirConfirmation(@Query('jeton') jeton: any) {
    return page(await this.svc.consulter(jeton, 'confirmer'), 'confirmer', jeton);
  }

  @Post('confirmer') @HttpCode(200) @EnTetesPage()
  async confirmer(@Body() corps: any) { return page(await this.svc.confirmer(corps?.jeton), 'confirmer'); }

  @Get('annuler') @EnTetesPage()
  async voirAnnulation(@Query('jeton') jeton: any) {
    return page(await this.svc.consulter(jeton, 'annuler'), 'annuler', jeton);
  }

  @Post('annuler') @HttpCode(200) @EnTetesPage()
  async annuler(@Body() corps: any) { return page(await this.svc.annuler(corps?.jeton), 'annuler'); }
}

/** Le jeton est dans l'URL : ni cache, ni référent, ni script, ni cadre. */
function EnTetesPage(): MethodDecorator {
  return (cible, cle, desc) => {
    for (const [nom, valeur] of [
      ['Content-Type', 'text/html; charset=utf-8'], ['Cache-Control', 'no-store'], ['Referrer-Policy', 'no-referrer'],
      ['X-Robots-Tag', 'noindex'], ['X-Content-Type-Options', 'nosniff'],
      ['Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"],
    ]) Header(nom, valeur)(cible, cle, desc);
  };
}

function page(r: Resultat, action: ActionJeton, jeton?: unknown): string {
  let titre: string, texte: string, formulaire = '';
  if (r.etat === 'a_confirmer') {
    const annule = action === 'annuler';
    titre = annule ? 'Annuler la suppression ?' : 'Supprimer votre compte Salorie ?';
    texte = annule ? 'Votre compte et vos données seront conservés.'
      : 'Votre compte et vos données seront supprimés dans 30 jours. D’ici là, le lien d’annulation reçu par e-mail reste valable.';
    // `consulter` a validé la signature : le jeton ne contient que [A-Za-z0-9_.-].
    formulaire = `<form method="post" action="${action}"><input type="hidden" name="jeton" value="${String(jeton).replace(/[^\w.-]/g, '')}">`
      + `<button>${annule ? 'Annuler la suppression' : 'Confirmer la suppression'}</button></form>`;
  } else if (r.etat === 'confirmee') {
    titre = 'Suppression programmée';
    const le = r.suppressionEffectiveLe.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    texte = `Votre compte sera supprimé le ${le}. Pour annuler avant cette date, utilisez le lien d’annulation reçu par e-mail.`;
  } else if (r.etat === 'annulee') {
    titre = 'Demande annulée'; texte = 'Votre compte est conservé. Rien ne sera supprimé.';
  } else if (r.etat === 'trop_tard') {
    titre = 'Suppression déjà commencée'; texte = 'Le délai de 30 jours est écoulé : la demande ne peut plus être annulée.';
  } else {
    titre = 'Lien invalide ou expiré'; texte = 'Refaites une demande, ou écrivez à support@salorie.com.';
  }
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${titre}</title>`
    + `<style>body{font:16px/1.6 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#1e293b}button{font:inherit;padding:.7rem 1.2rem;border:0;border-radius:.5rem;background:#1f6b3c;color:#fff;cursor:pointer}</style>`
    + `</head><body><h1>${titre}</h1><p>${texte}</p>${formulaire}</body></html>`;
}
