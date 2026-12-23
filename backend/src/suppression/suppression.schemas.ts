import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

/**
 * Cycle de vie d'une demande publique de suppression :
 *
 *   envoi ──► attente_confirmation ──► confirmee ──► en_cours ──► executee
 *     │                │                   │             └─► echec ──► (nouvel essai)
 *     ├─► echec_envoi  └─► (expire)        ├─► annulee
 *     └─► sans_compte                      └─► abandonnee (compte recréé entre-temps)
 *
 * Seuls `attente_confirmation` et `confirmee` s'annulent : dès `en_cours`, des
 * données ont pu disparaître et promettre un retour serait mentir.
 */
export type StatutDemande =
  | 'envoi' | 'echec_envoi' | 'sans_compte' | 'attente_confirmation'
  | 'confirmee' | 'annulee' | 'en_cours' | 'echec' | 'executee' | 'abandonnee';

@Schema({ timestamps: true, collection: 'demandes_suppression' })
export class DemandeSuppression {
  /** E-mail en minuscules = identifiant du compte. Retiré une fois la suppression faite. */
  @Prop({ type: String }) email?: string;
  /** Identifiant Clerk constaté à la demande : protège un compte recréé depuis. */
  @Prop({ type: String }) identiteClerk?: string;
  @Prop({ type: String, maxlength: 1000 }) motif?: string;
  @Prop({ type: String, required: true }) scope: string;
  @Prop({ type: String, required: true }) statut: StatutDemande;
  @Prop({ type: Date, required: true }) demandeLe: Date;
  @Prop({ type: Date }) confirmeeLe?: Date;
  @Prop({ type: Date, required: true }) suppressionEffectiveLe: Date;
  @Prop({ type: Date }) executeeLe?: Date;
  /** Avant cette date, aucun traitement ne reprend la demande (verrou ou attente). */
  @Prop({ type: Date }) reprendreApres?: Date;
  @Prop({ type: Number, default: 0 }) tentatives: number;
  /** Noms des étapes en échec, jamais le message brut (il peut contenir l'e-mail). */
  @Prop({ type: [String], default: [] }) etapesEnEchec: string[];
  /** Purge automatique. ABSENT tant qu'une suppression confirmée reste à exécuter. */
  @Prop({ type: Date }) expireAt?: Date;
}
export const DemandeSuppressionSchema = SchemaFactory.createForClass(DemandeSuppression);
DemandeSuppressionSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
DemandeSuppressionSchema.index({ statut: 1, suppressionEffectiveLe: 1 });
DemandeSuppressionSchema.index({ email: 1, statut: 1 });
