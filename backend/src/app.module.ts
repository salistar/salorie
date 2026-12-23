import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { SentryModule, SentryGlobalFilter } from '@sentry/nestjs/setup';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { MongooseModule } from '@nestjs/mongoose';
import { FirebaseService } from './firebase.service';
import { SecretsService } from './secrets.service';
import { RedisService } from './redis.service';
import { UsersController } from './users/users.controller';
import { UsersService } from './users/users.service';
import { FilesController } from './files/files.controller';
import { HealthController } from './health.controller';
import { NutritionController } from './nutrition/nutrition.controller';
import { NutritionService } from './nutrition/nutrition.service';
import { InsightsController } from './insights/insights.controller';
import { InsightsService } from './insights/insights.service';
import { AiController } from './ai/ai.controller';
import { AiService } from './ai/ai.service';
import { MlController } from './ml/ml.controller';
import { MlService } from './ml/ml.service';
import { PipelineController } from './pipeline/pipeline.controller';
import { PipelineService } from './pipeline/pipeline.service';
import { MirrorEvent, MirrorEventSchema, MirrorUser, MirrorUserSchema, FeatureStore, FeatureStoreSchema, OutboxItem, OutboxItemSchema } from './pipeline/pipeline.schemas';
import { RacesController } from './races/races.controller';
import { RacesService } from './races/races.service';
import { VirtualRace, VirtualRaceSchema, RaceParticipant, RaceParticipantSchema, Medal, MedalSchema } from './races/races.schemas';
import { OrgsController } from './orgs/orgs.controller';
import { OrgsService } from './orgs/orgs.service';
import { Organization, OrganizationSchema, Membership, MembershipSchema, Invite, InviteSchema } from './orgs/orgs.schemas';
import { FastingGateway } from './fasting/fasting.gateway';
import { TwinModule } from './twin/twin.module';
import { NewsController } from './news/news.controller';
import { NewsService } from './news/news.service';
import { NewsItem, NewsItemSchema } from './news/news.schemas';
import { ReceiptModule } from './receipt/receipt.module';
import { FridgeModule } from './fridge/fridge.module';
import { ObjectiveModule } from './objective/objective.module';
import { MenuModule } from './menu/menu.module';
import { BarcodeModule } from './barcode/barcode.module';
import { SupportMailController } from './support-mail/support-mail.controller';
import { SupportMailService } from './support-mail/support-mail.service';
import { SupportEmail, SupportEmailSchema } from './support-mail/support-mail.schemas';
import { SocialGateway } from './social/social.gateway';
import { MurService } from './social/mur.service';
import { MurController } from './social/social.controller';
import { Publication, PublicationSchema, GroupeAmis, GroupeAmisSchema } from './social/social.schemas';
import { SocialController } from './social/social.controller';
import { RaceChatMessage, RaceChatMessageSchema, RaceChatMute, RaceChatMuteSchema } from './social/social.schemas';
import { SuppressionController } from './suppression/suppression.controller';
import { SuppressionService } from './suppression/suppression.service';
import { EffacementService } from './suppression/effacement.service';
import { IdentiteService } from './suppression/identite.service';
import { CourrielNonConfigure, ServiceCourriel } from './suppression/courriel';
import { DemandeSuppression, DemandeSuppressionSchema } from './suppression/suppression.schemas';

// Pipeline analytics (CDC Firestore→Mongo + feature store + outbox + multi-tenant)
// — activé uniquement si Mongo est configuré (sinon DI échoue au boot standalone).
const HAS_MONGO = !!process.env.MONGO_URI;
const PIPELINE_FEATURES = HAS_MONGO
  ? [
      MongooseModule.forFeature([
        { name: MirrorEvent.name, schema: MirrorEventSchema },
        { name: MirrorUser.name, schema: MirrorUserSchema },
        { name: FeatureStore.name, schema: FeatureStoreSchema },
        { name: OutboxItem.name, schema: OutboxItemSchema },
        { name: VirtualRace.name, schema: VirtualRaceSchema },
        { name: RaceParticipant.name, schema: RaceParticipantSchema },
        { name: Medal.name, schema: MedalSchema },
        { name: Organization.name, schema: OrganizationSchema },
        { name: Membership.name, schema: MembershipSchema },
        { name: Invite.name, schema: InviteSchema },
        { name: NewsItem.name, schema: NewsItemSchema },
        { name: SupportEmail.name, schema: SupportEmailSchema },
        { name: RaceChatMessage.name, schema: RaceChatMessageSchema },
        { name: Publication.name, schema: PublicationSchema },
        { name: GroupeAmis.name, schema: GroupeAmisSchema },
        { name: RaceChatMute.name, schema: RaceChatMuteSchema },
        { name: DemandeSuppression.name, schema: DemandeSuppressionSchema },
      ]),
      // ⚠ LA PASSERELLE GRAPHQL A ÉTÉ RETIRÉE LE 13/09/2026.
      // Elle exposait `/graphql` avec trois requêtes — statut du pipeline, flux
      // d'événements, features d'un utilisateur — qui ont TOUTES leur
      // équivalent REST juste à côté : `GET /pipeline/status`,
      // `GET /pipeline/events`, `GET /pipeline/features/:userId`. C'était donc
      // une seconde surface sur le même service, pas une fonctionnalité de plus.
      //
      // Aucun client du dépôt ne l'appelait — vérifié dans le mobile et le web.
      // Elle restait pourtant vivante en production, et il avait déjà fallu lui
      // poser un correctif d'IDOR : deux portes sur la même donnée, c'est deux
      // fois l'occasion d'en oublier une.
      //
      // Son retrait ferme aussi `lodash` et `ws` (deux alertes hautes) plus
      // quatre moyennes, qui n'arrivaient que par Apollo.
    ]
  : [];

import { ReferralController } from './referral/referral.controller';
import { StravaController } from './strava/strava.controller';
import { StravaService } from './strava/strava.service';
import { ReferralService } from './referral/referral.service';

import { FlagsController } from './flags/flags.controller';
import { FlagsService } from './flags/flags.service';

import { AccountController } from './account/account.controller';
import { AccountService } from './account/account.service';

@Module({
  imports: [
    // Sentry en PREMIER module : il enveloppe les autres pour capturer ce qui
    // échoue à leur initialisation. L'init du SDK, elle, vit dans `instrument.ts`
    // (importé tout en haut de main.ts) — ce module ne fait que le brancher à Nest.
    SentryModule.forRoot(),
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    TwinModule,
    ObjectiveModule,
    MenuModule,
    ReceiptModule,
    FridgeModule,
    BarcodeModule,
    // Mongo is optional — only connect when MONGO_URI is set (docker-compose),
    // so the API boots standalone for Firestore/OFF/Redis-only endpoints.
    // Pool de connexions dimensionné pour la charge (100k users) : réutilise les
    // sockets Mongo au lieu d'en ouvrir/fermer par requête. serverSelectionTimeoutMS
    // borne l'attente si le primary est injoignable (évite les requêtes pendues).
    ...(HAS_MONGO
      ? [
          MongooseModule.forRoot(process.env.MONGO_URI!, {
            maxPoolSize: 50,
            minPoolSize: 5,
            serverSelectionTimeoutMS: 5000,
          }),
        ]
      : []),
    ...PIPELINE_FEATURES,
  ],
  controllers: [HealthController, FlagsController, SocialController, UsersController, ReferralController, StravaController, AccountController, FilesController, NutritionController, InsightsController, AiController, MlController, ...(HAS_MONGO ? [PipelineController, RacesController, OrgsController, NewsController, SupportMailController, MurController, SuppressionController] : [])],
  providers: [
    // Capture les exceptions non gérées des contrôleurs AVANT que Nest ne les
    // transforme en 500 anonymes. Placé en tête : les filtres déclarés ensuite
    // gardent la main sur ce qu'ils traitent déjà (HttpException, etc.).
    { provide: APP_FILTER, useClass: SentryGlobalFilter },
    FirebaseService, SecretsService, RedisService, FlagsService, UsersService, ReferralService, StravaService, AccountService, NutritionService, InsightsService, AiService, MlService, FastingGateway, ...(HAS_MONGO ? [PipelineService, RacesService, OrgsService, NewsService, SupportMailService, SocialGateway, MurService, SuppressionService, EffacementService, IdentiteService, { provide: ServiceCourriel, useClass: CourrielNonConfigure }] : [])],
})
export class AppModule {}
