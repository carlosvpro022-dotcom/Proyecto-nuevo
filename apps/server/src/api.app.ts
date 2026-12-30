import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import { CONFIG, type Config } from './common/config.js';

/** Ajustes comunes al arranque real y a las pruebas. Sin CORS: la web usa el mismo origen. */
export function configureApi(app: NestExpressApplication): void {
  app.set('trust proxy', app.get<Config>(CONFIG).TRUSTED_PROXIES);
  app.disable('x-powered-by');
  app.setGlobalPrefix('api');
  app.use(cookieParser());
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    next();
  });
  app.enableShutdownHooks();
}
