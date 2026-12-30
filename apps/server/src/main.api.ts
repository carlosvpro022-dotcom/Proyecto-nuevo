import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { configureApi } from './api.app.js';
import { ApiModule } from './api.module.js';
import { CONFIG, type Config } from './common/config.js';

const app = await NestFactory.create<NestExpressApplication>(ApiModule, { logger: ['error', 'warn'] });
configureApi(app);
const { PORT } = app.get<Config>(CONFIG);
await app.listen(PORT);
console.log(`API en el puerto ${PORT}`);
