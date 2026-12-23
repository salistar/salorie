import { MongoMemoryServer } from 'mongodb-memory-server';
import type { INestApplication } from '@nestjs/common';
import type { Connection, Model } from 'mongoose';
import { FauxFirestore } from './faux-firestore';

// L'APPLICATION ENTIÈRE est démarrée (vrai AppModule, vrai Mongo en mémoire) : une
// route mal préfixée ou une dépendance non fournie échoue ici, pas en production.
// Firestore, Clerk, Redis et l'e-mail sont simulés ; aucune requête ne sort.
const MOI = 'moi@exemple.com';
const AUTRE = 'autre@exemple.com';
const JOUR = 86_400_000;
const ROUTE = '/api/v1/public/nutrition/supprimer-compte';

describe('Suppression de compte publique', () => {
  let mongod: MongoMemoryServer, app: INestApplication, base: string, mongo: Connection;
  let svc: any, demandes: Model<any>;
  let fs: FauxFirestore, clerk: Map<string, string>, envois: any[], compteurs: Map<string, number>;
  let panneCourriel: false | 'erreur' | 'lent', courrielConfigure: boolean, panneClerk: boolean, panneRedis: boolean;
  const firebaseSupprimes: string[] = [];
  const vraiFetch = global.fetch;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    Object.assign(process.env, {
      MONGO_URI: mongod.getUri(), SENTRY_DSN: '', FIREBASE_SERVICE_ACCOUNT: '{}', API_PUBLIC_URL: 'https://api.test',
      INSIGHTS_CRON: '0 0 1 1 *', PIPELINE_CRON: '0 0 1 1 *', MILESTONE_CRON: '0 0 1 1 *',
    });
    global.fetch = (async (url: any, init: any) => {
      const u = new URL(String(url));
      if (u.hostname === '127.0.0.1') return vraiFetch(url, init);
      if (u.hostname !== 'api.clerk.com') throw new Error(`requête sortante interdite : ${u.hostname}`);
      if (panneClerk) return new Response('{}', { status: 500 });
      if (init?.method === 'DELETE') {
        const id = u.pathname.split('/').pop();
        for (const [e, i] of clerk) if (i === id) { clerk.delete(e); return Response.json({ deleted: true }); }
        return new Response('{}', { status: 404 });
      }
      const e = u.searchParams.get('email_address')!;
      return Response.json(clerk.has(e) ? [{ id: clerk.get(e), primary_email_address_id: 'p', email_addresses: [{ id: 'p', email_address: e }] }] : []);
    }) as any;

    // Après les variables : app.module lit MONGO_URI au chargement.
    const { Test } = await import('@nestjs/testing');
    const { AppModule } = await import('../src/app.module');
    const { FirebaseService } = await import('../src/firebase.service');
    const { RedisService } = await import('../src/redis.service');
    const { ServiceCourriel } = await import('../src/suppression/courriel');
    const { SuppressionService } = await import('../src/suppression/suppression.service');
    const { getConnectionToken } = await import('@nestjs/mongoose');
    const m = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(FirebaseService).useValue({ db: () => fs, auth: () => ({ deleteUser: async (id: string) => { firebaseSupprimes.push(id); throw { code: 'auth/user-not-found' }; } }) })
      .overrideProvider(RedisService).useValue({
        incr: async (k: string) => { if (panneRedis) return null; const n = (compteurs.get(k) || 0) + 1; compteurs.set(k, n); return n; },
        getJSON: async () => null, setJSON: async () => undefined,
      })
      .overrideProvider(ServiceCourriel).useValue({
        estConfigure: () => courrielConfigure,
        envoyer: async (c: any) => {
          envois.push(c);
          if (panneCourriel === 'erreur') throw new Error('refusé');
          if (panneCourriel === 'lent') await new Promise((r) => setTimeout(r, 5000).unref());
        },
      }).compile();
    app = m.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as any).port}`;
    svc = app.get(SuppressionService);
    mongo = app.get(getConnectionToken());
    demandes = mongo.model('DemandeSuppression');
    await demandes.init();
  }, 120_000);

  afterAll(async () => { await app?.close(); await mongod?.stop(); global.fetch = vraiFetch; });

  beforeEach(async () => {
    process.env.SUPPRESSION_SECRET = 's'.repeat(40);
    process.env.CLERK_SECRET_KEY = 'cle-de-test';
    fs = new FauxFirestore(); clerk = new Map([[MOI, 'clerk_moi']]); envois = []; compteurs = new Map();
    panneCourriel = false; courrielConfigure = true; panneClerk = false; panneRedis = false;
    fs.docs.set(`users/${MOI}`, { familyId: 'fam_autre' });
    await Promise.all(Object.values(mongo.models).map((x) => x.deleteMany({})));
  });

  const demander = (corps: any = {}) => vraiFetch(base + ROUTE, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'salorie_id_complet', confirmationEmail: MOI, ...corps }),
  });
  const jeton = (action: string, i = envois.length - 1) => new RegExp(`/${action}\\?jeton=([\\w.-]+)`).exec(envois[i].texte)![1];
  const soumettre = async (action: string, j: string) => (await vraiFetch(`${base}${ROUTE}/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ jeton: j }),
  })).text();
  const confirmee = async () => { await demander(); await soumettre('confirmer', jeton('confirmer')); };
  const echeance = () => demandes.updateMany({ statut: { $in: ['confirmee', 'echec', 'en_cours'] } }, { $set: { suppressionEffectiveLe: new Date(0), reprendreApres: new Date(0) } });

  describe('la demande', () => {
    it('répond avec la forme attendue par le site, sans rien supprimer', async () => {
      const r = await demander({ motif: 'test' });
      expect(r.status).toBe(202);
      const c = await r.json();
      expect(Object.keys(c).sort()).toEqual(['annulable', 'demandeLe', 'scope', 'suppressionEffectiveLe']);
      expect(c).toMatchObject({ scope: 'salorie_id_complet', annulable: true });
      expect(Date.parse(c.suppressionEffectiveLe) - Date.parse(c.demandeLe)).toBe(30 * JOUR);
      expect(await demandes.findOne().lean()).toMatchObject({ email: MOI, statut: 'attente_confirmation', motif: 'test' });
      expect(fs.docs.has(`users/${MOI}`)).toBe(true);
    });

    it('répond pareil quand le compte n’existe pas, et ne lui donne aucun lien', async () => {
      const a = await demander(); const b = await demander({ confirmationEmail: 'inconnu@exemple.com' });
      expect(b.status).toBe(a.status);
      const [ca, cb] = [await a.json(), await b.json()];
      expect(Object.keys(cb)).toEqual(Object.keys(ca));
      expect([cb.scope, cb.annulable]).toEqual([ca.scope, ca.annulable]);
      expect(envois.map((e) => e.a)).toEqual([MOI, 'inconnu@exemple.com']);
      expect(envois[1].texte).not.toContain('jeton=');
    });

    it.each([MOI, 'inconnu@exemple.com'])('échoue en 503 si l’e-mail est refusé (%s), et le lien ne vaut rien', async (confirmationEmail) => {
      panneCourriel = 'erreur';
      expect((await demander({ confirmationEmail })).status).toBe(503);
      if (confirmationEmail !== MOI) return;
      await new Promise((r) => setTimeout(r, 100));
      expect(await soumettre('confirmer', jeton('confirmer'))).toContain('Lien invalide');
    });

    it('échoue en 503 bien avant les 10 s du site si l’e-mail traîne', async () => {
      panneCourriel = 'lent';
      const t = Date.now();
      expect((await demander()).status).toBe(503);
      expect(Date.now() - t).toBeLessThan(9000);
    });

    it.each([
      ['fournisseur e-mail', () => { courrielConfigure = false; }],
      ['SUPPRESSION_SECRET', () => { process.env.SUPPRESSION_SECRET = 'court'; }],
      ['CLERK_SECRET_KEY', () => { process.env.CLERK_SECRET_KEY = ''; }],
      ['Clerk en panne', () => { panneClerk = true; }],
      ['Firestore en panne', () => { fs.enPanne.add('users'); }],
      ['Redis', () => { panneRedis = true; }],
    ])('échoue en 503 sans envoyer : %s', async (_n, casser) => {
      casser();
      expect((await demander()).status).toBe(503);
      expect(envois).toHaveLength(0);
    });

    it('refuse nutrition_uniquement explicitement, sans rien enregistrer', async () => {
      const r = await demander({ scope: 'nutrition_uniquement' });
      expect(r.status).toBe(422);
      expect((await r.json()).message).toContain('Nutrition');
      expect(await demandes.countDocuments()).toBe(0);
      expect(envois).toHaveLength(0);
    });

    it.each([
      { scope: 'tout' }, { scope: undefined }, { confirmationEmail: 'x' }, { confirmationEmail: { $ne: null } },
      { confirmationEmail: 'a@b.co,c@d.co' }, { confirmationEmail: 'a/b@c.co' }, { motif: 'x'.repeat(1001) }, { motif: { a: 1 } },
    ])('refuse un corps invalide %#', async (c) => { expect((await demander(c)).status).toBe(400); });

    it('limite à 3 demandes par heure et par adresse, sans tenir compte de la casse', async () => {
      const codes = [];
      for (const e of [MOI, MOI.toUpperCase(), ` ${MOI} `, MOI]) codes.push((await demander({ confirmationEmail: e })).status);
      expect(codes).toEqual([202, 202, 202, 429]);
      expect((await demander({ confirmationEmail: AUTRE })).status).toBe(202);
    });
  });

  describe('les liens', () => {
    it('ouvrir le lien ne confirme rien ; le bouton, oui', async () => {
      await demander();
      const r = await vraiFetch(`${base}${ROUTE}/confirmer?jeton=${jeton('confirmer')}`);
      expect(r.headers.get('content-type')).toContain('text/html');
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
      expect(await r.text()).toContain('<form');
      expect((await demandes.findOne().lean() as any).statut).toBe('attente_confirmation');
      expect(await soumettre('confirmer', jeton('confirmer'))).toContain('Suppression programmée');
      const d: any = await demandes.findOne().lean();
      expect(d.statut).toBe('confirmee');
      expect(d.expireAt).toBeUndefined(); // sinon Mongo l'effacerait avant l'exécution
      expect(+d.suppressionEffectiveLe - +d.confirmeeLe).toBe(30 * JOUR);
      await soumettre('confirmer', jeton('confirmer'));
      expect((await demandes.findOne().lean() as any).suppressionEffectiveLe).toEqual(d.suppressionEffectiveLe);
    });

    it('refuse un jeton modifié, expiré ou prévu pour l’autre action', async () => {
      const { creerJeton } = await import('../src/suppression/jeton');
      await demander();
      const id = String((await demandes.findOne().lean() as any)._id);
      const j = jeton('confirmer');
      for (const faux of [`${j}x`, `x${j}`, jeton('annuler'), '', creerJeton(id, 'confirmer', new Date(Date.now() - 1), process.env.SUPPRESSION_SECRET!), creerJeton(id, 'confirmer', new Date(Date.now() + 1e6), 'z'.repeat(40))]) {
        expect(await soumettre('confirmer', faux)).toContain('Lien invalide');
      }
      expect((await demandes.findOne().lean() as any).statut).toBe('attente_confirmation');
    });

    it('annuler arrête toutes les demandes de l’adresse', async () => {
      await confirmee(); const premier = jeton('annuler'); await confirmee();
      expect(await soumettre('annuler', premier)).toContain('Demande annulée');
      await demandes.updateMany({}, { $set: { suppressionEffectiveLe: new Date(0) } });
      expect(await svc.executerEcheances()).toEqual({ executees: 0, echecs: 0, abandonnees: 0 });
      expect(fs.docs.has(`users/${MOI}`)).toBe(true);
    });
  });

  describe('l’exécution différée', () => {
    it('ne touche à rien avant 30 jours, ni sans confirmation', async () => {
      await confirmee(); await demander();
      expect((await svc.executerEcheances()).executees).toBe(0);
      await demandes.updateMany({}, { $set: { statut: 'attente_confirmation', suppressionEffectiveLe: new Date(0) } });
      expect((await svc.executerEcheances()).executees).toBe(0);
      expect(clerk.has(MOI)).toBe(true);
    });

    it('efface tout le compte et rien de celui des autres', async () => {
      const semer = (qui: string, k: string) => {
        const p = (c: string, d: any) => fs.docs.set(c, d);
        p(`users/${qui}`, { familyId: 'fam_tiers', friends: [], friend_requests: [], friend_pending: [] });
        p(`users/${qui}/logs/1`, { kcal: 1 }); p(`public_profiles/${qui}`, {}); p(`strava_tokens/${qui}`, null);
        p(`marketplace_listings/${k}`, { ownerUid: qui }); p(`kudos/${k}`, { fromId: qui, ownerDocId: 'tiers' });
        p(`reports/${k}`, { reporterId: qui, targetOwner: 'tiers' }); p(`sport_matches/${k}`, { hostUid: qui, participants: [qui] });
        p(`sport_reservations/${k}`, { uid: qui }); p(`referrals/${k}`, { ownerUid: qui }); p(`referrals_claims/${qui}`, { ownerUid: 'tiers' });
        p(`leagues/2026-51/members/${qui}`, { xp: 1 }); p(`races/r/participants/${qui}`, {}); p(`city_challenges/c/contrib/${qui}`, {});
        p(`community_routes/${k}`, { authorId: qui, authorName: 'N' }); p(`custom_products/${k}`, { createdBy: qui, name: 'P' });
        p(`feature_requests/${k}`, { userId: qui, userName: 'N', upvotes: [qui, 'tiers'] });
      };
      semer(MOI, 'moi'); semer(AUTRE, 'autre');
      fs.docs.delete(`strava_tokens/${MOI}`); fs.docs.delete(`strava_tokens/${AUTRE}`);
      fs.docs.set('users/tiers', { friends: [MOI, AUTRE], friend_requests: [MOI], friend_pending: [] });
      fs.docs.set('families/fam_tiers', { ownerUid: 'tiers', members: [{ uid: 'tiers', email: 'tiers' }, { uid: MOI, email: MOI }, { uid: AUTRE, email: AUTRE }] });
      for (const [modele, champ, plus] of [
        ['MirrorUser', 'userId', {}], ['FeatureStore', 'userId', {}], ['Medal', 'userId', { raceId: 'r' }], ['RaceParticipant', 'userId', { raceId: 'r' }],
        ['Membership', 'userId', { orgId: 'o' }], ['Publication', 'uid', { texte: 't' }],
      ] as any[]) for (const q of [MOI, AUTRE]) await mongo.model(modele).create({ [champ]: q, ...plus });
      await mongo.model('GroupeAmis').create({ uid: AUTRE, nom: 'g', membres: [MOI, 'tiers'] });

      await confirmee(); await echeance();
      expect(await svc.executerEcheances()).toEqual({ executees: 1, echecs: 0, abandonnees: 0 });

      expect(clerk.has(MOI)).toBe(false);
      expect(firebaseSupprimes).toContain(MOI);
      // Balayage GLOBAL : l'adresse ne doit subsister nulle part, ni en clé ni en valeur.
      expect(JSON.stringify([...fs.docs])).not.toContain(MOI);
      for (const m of Object.values(mongo.models)) expect(JSON.stringify(await m.find().lean())).not.toContain(MOI);
      // L'autre compte est intact.
      expect(fs.docs.has(`users/${AUTRE}/logs/1`)).toBe(true);
      expect(fs.docs.get('users/tiers').friends).toEqual([AUTRE]);
      expect(fs.docs.get('families/fam_tiers').members).toHaveLength(2);
      expect(fs.docs.get('sport_matches/autre').participants).toEqual([AUTRE]);
      expect(fs.docs.get('custom_products/moi').name).toBe('P');
      expect(await mongo.model('Medal').countDocuments({ userId: AUTRE })).toBe(1);
      expect(await demandes.findOne().lean()).toMatchObject({ statut: 'executee' });
      expect(await soumettre('annuler', jeton('annuler'))).toContain('déjà commencée');
    });

    it('signale un échec partiel, garde la demande, puis la termine au nouvel essai', async () => {
      fs.docs.set('kudos/k', { fromId: MOI, ownerDocId: 'x' });
      await confirmee(); await echeance();
      fs.enPanne.add('kudos');
      expect(await svc.executerEcheances()).toEqual({ executees: 0, echecs: 1, abandonnees: 0 });
      expect(await demandes.findOne().lean()).toMatchObject({ statut: 'echec', email: MOI, etapesEnEchec: expect.arrayContaining(['kudos.fromId']) });
      expect(fs.docs.has(`users/${MOI}`)).toBe(true); // supprimé en dernier seulement
      expect(await svc.executerEcheances()).toEqual({ executees: 0, echecs: 0, abandonnees: 0 }); // attente respectée
      expect(await soumettre('annuler', jeton('annuler'))).toContain('déjà commencée');
      fs.enPanne.clear(); await echeance();
      expect((await svc.executerEcheances()).executees).toBe(1);
      expect(fs.docs.has('kudos/k')).toBe(false);
    });

    it('n’exécute pas deux fois la même demande en parallèle', async () => {
      await confirmee(); await echeance();
      const r = await Promise.all([svc.executerEcheances(), svc.executerEcheances()]);
      expect(r[0].executees + r[1].executees).toBe(1);
    });

    it('épargne un compte recréé avec la même adresse', async () => {
      await confirmee(); await echeance();
      clerk.set(MOI, 'clerk_nouveau');
      expect(await svc.executerEcheances()).toEqual({ executees: 0, echecs: 0, abandonnees: 1 });
      expect(fs.docs.has(`users/${MOI}`)).toBe(true);
      expect(clerk.get(MOI)).toBe('clerk_nouveau');
    });
  });

  it('la configuration livrée n’a aucun fournisseur d’e-mail : la route échoue fermée', async () => {
    const { CourrielNonConfigure } = await import('../src/suppression/courriel');
    const c = new CourrielNonConfigure();
    expect(c.estConfigure()).toBe(false);
    await expect(c.envoyer()).rejects.toThrow();
  });
});
