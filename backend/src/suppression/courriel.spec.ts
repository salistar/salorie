import { CourrielBrevo } from './courriel';

const MESSAGE = { a: 'moi@exemple.com', sujet: 'Sujet', texte: 'Texte', html: '<p>Texte</p>' };

describe('CourrielBrevo', () => {
  const vraiFetch = global.fetch;
  const repondre = (r: () => Promise<Response>) => { const f = jest.fn(r); global.fetch = f as any; return f; };
  beforeEach(() => { process.env.BREVO_API_KEY = 'cle-test'; delete process.env.COURRIEL_EXPEDITEUR; });
  afterEach(() => { global.fetch = vraiFetch; delete process.env.BREVO_API_KEY; delete process.env.COURRIEL_EXPEDITEUR; });

  it('envoie la requête attendue par Brevo', async () => {
    const f = repondre(async () => Response.json({ messageId: '<1@brevo>' }, { status: 201 }));
    await new CourrielBrevo().envoyer(MESSAGE);
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(init.method).toBe('POST');
    expect(init.headers['api-key']).toBe('cle-test');
    expect(JSON.parse(init.body)).toEqual({
      sender: { name: 'Salorie', email: 'support@salorie.com' }, to: [{ email: 'moi@exemple.com' }],
      subject: 'Sujet', textContent: 'Texte', htmlContent: '<p>Texte</p>',
    });
  });

  it('utilise COURRIEL_EXPEDITEUR quand il est renseigné', async () => {
    process.env.COURRIEL_EXPEDITEUR = 'compte@salorie.com';
    const f = repondre(async () => Response.json({ messageId: 'x' }, { status: 201 }));
    await new CourrielBrevo().envoyer(MESSAGE);
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).sender.email).toBe('compte@salorie.com');
  });

  it('sans clé : non configuré, et rien ne part', async () => {
    process.env.BREVO_API_KEY = ' ';
    const f = repondre(async () => Response.json({}));
    expect(new CourrielBrevo().estConfigure()).toBe(false);
    await expect(new CourrielBrevo().envoyer(MESSAGE)).rejects.toThrow('BREVO_API_KEY');
    expect(f).not.toHaveBeenCalled();
  });

  it.each([
    ['clé refusée', async () => Response.json({ code: 'unauthorized', message: 'moi@exemple.com' }, { status: 401 }), 'Brevo 401 unauthorized'],
    ['crédits épuisés', async () => Response.json({ code: 'not_enough_credits' }, { status: 402 }), 'Brevo 402 not_enough_credits'],
    ['erreur sans JSON', async () => new Response('<html>', { status: 502 }), 'Brevo 502'],
    ['succès sans messageId', async () => Response.json({}, { status: 201 }), 'non confirmé'],
    ['réseau coupé', async () => { throw new Error('réseau'); }, 'réseau'],
  ])('lève une erreur sans divulguer l’adresse : %s', async (_n, r, attendu) => {
    repondre(r as any);
    const e = await new CourrielBrevo().envoyer(MESSAGE).then(() => null, (x) => x);
    expect(e.message).toContain(attendu);
    expect(e.message).not.toContain('moi@exemple.com');
  });
});
