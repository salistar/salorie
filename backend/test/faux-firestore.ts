import { FieldValue } from 'firebase-admin/firestore';

/** Firestore en mémoire, réduit à ce qu'utilise l'effacement. Clé = chemin complet. */
export class FauxFirestore {
  docs = new Map<string, any>();
  /** Collections dont toute requête échoue, pour simuler une panne partielle. */
  enPanne = new Set<string>();

  private verifier(col: string) { if (this.enPanne.has(col)) throw new Error(`panne ${col}`); }

  private ref(chemin: string): any {
    return {
      path: chemin, id: chemin.split('/').pop(),
      get: async () => { this.verifier(chemin.split('/')[0]); return this.snap(chemin); },
      delete: async () => { this.docs.delete(chemin); },
      collection: (n: string) => this.collection(`${chemin}/${n}`),
    };
  }
  private snap(chemin: string) {
    return { exists: this.docs.has(chemin), id: chemin.split('/').pop(), data: () => this.docs.get(chemin), ref: this.ref(chemin) };
  }
  private maj(chemin: string, v: any) {
    if (!this.docs.has(chemin)) throw new Error(`update sur document absent : ${chemin}`);
    const d = { ...this.docs.get(chemin) };
    for (const [k, x] of Object.entries<any>(v)) {
      if (x instanceof FieldValue) {
        d[k] = d[k].filter((y: any) => !(x as any).isEqual(FieldValue.arrayRemove(y)));
      } else d[k] = x;
    }
    this.docs.set(chemin, d);
  }
  collection(chemin: string): any {
    const enfants = () => [...this.docs.keys()].filter((k) => k.startsWith(`${chemin}/`) && k.split('/').length === chemin.split('/').length + 1);
    return {
      doc: (id: string) => this.ref(`${chemin}/${id}`),
      where: (champ: string, op: string, v: any) => ({
        get: async () => {
          this.verifier(chemin);
          return { docs: enfants().filter((k) => { const x = this.docs.get(k)[champ]; return op === '==' ? x === v : Array.isArray(x) && x.includes(v); }).map((k) => this.snap(k)) };
        },
      }),
      listDocuments: async () => {
        const n = chemin.split('/').length;
        return [...new Set([...this.docs.keys()].filter((k) => k.startsWith(`${chemin}/`)).map((k) => k.split('/').slice(0, n + 1).join('/')))].map((k) => this.ref(k));
      },
    };
  }
  batch() {
    const ops: (() => void)[] = [];
    return {
      delete: (r: any) => ops.push(() => this.docs.delete(r.path)),
      update: (r: any, v: any) => ops.push(() => this.maj(r.path, v)),
      commit: async () => ops.forEach((o) => o()),
    };
  }
  async runTransaction(f: any) { return f({ get: (r: any) => r.get(), update: (r: any, v: any) => this.maj(r.path, v) }); }
  async recursiveDelete(r: any) { for (const k of [...this.docs.keys()]) if (k === r.path || k.startsWith(`${r.path}/`)) this.docs.delete(k); }
}
