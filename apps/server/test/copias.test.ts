import { expect, it } from 'vitest';
import { loadExternal, toKeep } from '../src/cli/externo.js';

it('reintentar muchas veces en un día no echa a las copias de otros días', () => {
  const tries = Array.from({ length: 20 }, (_, i) => `copia-20270103T${String(i).padStart(2, '0')}0000Z`);
  expect([...toKeep([...tries, 'copia-20270101T030000Z', 'copia-20270102T030000Z', 'notas.txt'], 2)]).toEqual(['copia-20270102T030000Z', 'copia-20270103T190000Z']);
});

it('el almacén externo va por https y con su nombre', () => {
  const env = (COPIAS_S3_URL: string) => ({ COPIAS_S3_URL, COPIAS_S3_ID: 'a', COPIAS_S3_SECRETO: 'b' });
  expect(loadExternal({ COPIAS_S3_URL: '', COPIAS_S3_ID: '', COPIAS_S3_SECRETO: '' })).toBeNull();
  expect(() => loadExternal(env('http://almacen.example/copias'))).toThrow(/https/);
  expect(() => loadExternal(env('https://almacen.example'))).toThrow(/nombre del almacén/);
  expect(loadExternal(env('https://almacen.example/copias'))).not.toBeNull();
});
