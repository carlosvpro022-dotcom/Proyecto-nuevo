export const QUEUES = {
  /** Propuestas aprobadas. */
  executions: 'ejecuciones',
  /** Avisos de Meta por procesar. */
  webhooks: 'avisos',
  /** Adjuntos de clientes por descargar. */
  files: 'archivos',
  /** Adjuntos por eliminar tras borrar los datos de una persona. */
  erasures: 'borrados',
  /** Nombre de quien escribe por Messenger. */
  profiles: 'perfiles',
  /** Plantillas, catálogo, publicaciones y estado de la conexión. */
  library: 'biblioteca',
  /** Mensajes de un envío a varios, por tandas. */
  sends: 'masivos',
  /** Preguntas a Meta sobre ciudades, intereses y tamaño de un público. */
  lookups: 'consultas',
  /** Lo que se pide a la IA. */
  ai: 'inteligencia',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];
