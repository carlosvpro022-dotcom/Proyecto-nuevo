import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { createUserInput } from '@nexus/contracts';
import { ApiModule } from '../api.module.js';
import { Db } from '../common/db.js';
import { UsersService } from '../modules/users/users.service.js';

// Uso: npm run crear-propietario -- correo@ejemplo.com "Nombre"
// Si ya existe un propietario con ese correo, genera un enlace para que recupere el acceso.
const [email, name] = process.argv.slice(2);
const input = createUserInput.safeParse({ email, name: name ?? email, role: 'propietario' });
if (!input.success) {
  console.error('Uso: npm run crear-propietario -- correo@ejemplo.com "Nombre"');
  process.exit(1);
}

const app = await NestFactory.createApplicationContext(ApiModule, { logger: ['error'] });
try {
  const users = app.get(UsersService);
  const existing = await app
    .get(Db)
    .query<{ id: string; role: string }>('select id, role from users where email = $1', [input.data.email]);
  const found = existing.rows[0];
  if (found && found.role !== 'propietario') throw new Error('Ese correo ya existe con otro rol');
  const { link } = found ? await users.accessLink('system', found.id) : await users.create('system', input.data);
  console.log(`Abre este enlace, de un solo uso, para fijar la contraseña:\n\n${link}\n`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await app.close();
}
