import { mergeApplicationConfig, ApplicationConfig } from '@angular/core';
import { provideServerRendering, withRoutes } from '@angular/ssr';
import { appConfig } from './app.config';
import { serverRoutes } from './app.routes.server';
import { provideNavigationFailureFlag } from './core/ssr/navigation-failure';

const serverConfig: ApplicationConfig = {
  // `provideNavigationFailureFlag` lets the Worker answer a failed render with a 503,
  // not a cached 404 (AECI-2254).
  providers: [provideServerRendering(withRoutes(serverRoutes)), provideNavigationFailureFlag()],
};

export const config = mergeApplicationConfig(appConfig, serverConfig);
