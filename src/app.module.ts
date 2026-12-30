import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthGuard } from './auth/auth.guard';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { EmailDeliveryService } from './auth/email-delivery.service';
import { DatabaseModule } from './database/database.module';
import { CoreController } from './core.controller';
import { CatalogController } from './catalog.controller';
import { WorkflowController } from './workflow.controller';
import { FilesController } from './files.controller';
import { AdminController } from './admin.controller';
import { IntegrationsController } from './integrations.controller';
import { IntegrationOAuthController } from './integration-oauth.controller';
import { IntegrationSyncController } from './integration-sync.controller';
import { IntegrationSyncWorker } from './integration-sync.worker';
import { ProductionProviderAdapterService } from './integration-provider-adapters.service';

@Module({
  imports: [DatabaseModule],
  controllers: [AuthController, CoreController, CatalogController, WorkflowController, FilesController, AdminController, IntegrationsController, IntegrationOAuthController, IntegrationSyncController],
  providers: [AuthService, EmailDeliveryService, IntegrationSyncWorker, ProductionProviderAdapterService, { provide: APP_GUARD, useClass: AuthGuard }],
})
export class AppModule {}
