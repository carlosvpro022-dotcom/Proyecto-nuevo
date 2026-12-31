// Criterio 6.3, la parte que no depende del modelo: un dato que no consta no llega a borrador.
import { describe, expect, it } from 'vitest';
import { check, figuresOf } from '../src/modules/ai/figures.js';
import { anonymize, minimize } from '../src/modules/ai/minimize.js';
import { parseTranscript, transcriptText } from '@nexus/contracts';

const KNOWLEDGE = [
  { id: 'tasa', title: 'Tasa', text: 'La tasa es del 1,8 % mensual. Plazos de 12 a 36 meses. Montos desde $500.000 hasta 20 millones.' },
  { id: 'horario', title: 'Horario', text: 'Lunes a viernes de 8:00 a 17:30. Teléfono 601 555 0100. Web https://www.ejemplo.co/creditos. Respondemos en 2 días hábiles.' },
];
const run = (text: string, client = '') => check(text, KNOWLEDGE, client);

describe('cifras y datos de un borrador', () => {
  it.each([
    'La tasa es del 1,8% mensual.', 'La tasa es 1.8 % al mes', 'Puedes elegir entre 12 y 36 meses', 'El plazo mínimo es de 12 meses',
    'Prestamos desde 500.000 pesos', 'Prestamos desde $500 mil', 'Hasta $20.000.000', 'Hasta 20 millones de pesos', 'Atendemos de 8 a 17:30',
    'Llámanos al 601 5550100', 'Mira www.ejemplo.co/creditos.', 'Te respondemos en 2 días', '1. Tu nombre\n2. Tu ciudad', 'Hola, ¿en qué te ayudo?',
  ])('consta: %s', (text) => expect(run(text).blocked).toEqual([]));

  it.each([
    ['La tasa es del 1,5 % mensual', '1,5 %'], ['Te respondemos en 24 horas', '24 horas'], ['El plazo es de 2 meses', '2 meses'], ['Hasta 200 millones', '200 millones'],
    ['Hasta 20 mil', '20 mil'], ['La tasa es del dos por ciento', 'dos por ciento'], ['Te responden en tres días', 'tres dias'],
    ['Entra en http://ejemplo-co.xyz/pago', 'http://ejemplo-co.xyz/pago'], ['Escribe a otro@correo.com', 'otro@correo.com'], ['Llama al 300 123 4567', '300 123 4567'], ['Paga en bit.ly/abc', 'bit.ly/abc'],
  ])('no consta: %s', (text, what) => expect(run(text).blocked).toContain(what));

  it('repite el importe que dijo el cliente, con aviso; una tasa suya, nunca', () => {
    const client = 'Necesito 7 millones y en otro lado me dan 0,9 %';
    expect(run('Para los 7 millones que necesitas', client)).toMatchObject({ blocked: [], warnings: ['«7 millones» solo lo ha dicho el cliente'] });
    expect(run('Te dejamos la tasa en 0,9 %', client).blocked).toEqual(['0,9 %']);
  });

  it('avisa de los compromisos que nadie ha escrito', () => {
    expect(run('Tu crédito ya está aprobado, garantizado.').warnings).toHaveLength(2);
    expect(run('Está disponible y el desembolso es inmediato').warnings).toHaveLength(2);
    expect(check('El estudio es gratis', [{ id: 'a', title: 'Estudio', text: 'El estudio es gratis' }], '').warnings).toEqual([]);
  });

  it('señala de qué conocimiento sale cada cifra', () => {
    expect([...run('La tasa es del 1,8 % y atendemos hasta las 17:30').found]).toEqual(['tasa', 'horario']);
  });

  it('distingue miles, decimales y escalas', () => {
    expect(figuresOf('1.500.000,50 y 2,5 y 3 mil millones').map((f) => f.value)).toEqual([1500000.5, 2.5, 3e9]);
  });
});

describe('datos personales que no se envían', () => {
  it('quita correos, teléfonos y documentos, y deja los importes', () => {
    expect(minimize('Soy ana@x.co, cel 300 123 4567 o +57 3001234567, cédula 1.020.304.050. Necesito 20.000.000')).toBe(
      'Soy [correo], cel [teléfono] o [teléfono], cédula [documento]. Necesito 20.000.000',
    );
    expect(minimize('Mi tarjeta 4111 1111 1111 1111')).toBe('Mi tarjeta [tarjeta o cuenta]');
  });
  it('en la evaluación, también el nombre', () => {
    expect(anonymize('Hola, soy Rosa. ROSA Pérez', ['Rosa Pérez', null])).toBe('Hola, soy [nombre]. [nombre] [nombre]');
  });
  it('lee una conversación pegada', () => {
    const text = 'Cliente: Hola\n¿qué tasa tienen?\nNegocio: Buenas';
    expect(parseTranscript(text)).toEqual([{ from: 'cliente', text: 'Hola\n¿qué tasa tienen?' }, { from: 'negocio', text: 'Buenas' }]);
    expect(parseTranscript(transcriptText(parseTranscript(text)))).toEqual(parseTranscript(text));
  });
});
