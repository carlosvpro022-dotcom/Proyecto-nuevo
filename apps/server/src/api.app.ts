import type { NestExpressApplication } from '@nestjs/platform-express';
import type { RawBodyRequest } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { json, type NextFunction, type Request, type Response } from 'express';
import { CONFIG, type Config } from './common/config.js';

/** Ajustes comunes al arranque real y a las pruebas. Sin CORS: la web usa el mismo origen. */
export function configureApi(app: NestExpressApplication): void {
  app.set('trust proxy', app.get<Config>(CONFIG).TRUSTED_PROXIES);
  app.disable('x-powered-by');
  app.setGlobalPrefix('api');
  // Meta firma los bytes exactos y manda hasta 3 MB; el resto de la API no necesita tanto.
  app.use('/api/webhooks', json({ limit: '4mb', verify: (req, _res, body) => void ((req as RawBodyRequest<Request>).rawBody = body) }));
  app.useBodyParser('json', { limit: '100kb' });
  app.use(cookieParser());
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    next();
  });
  app.enableShutdownHooks();
}
