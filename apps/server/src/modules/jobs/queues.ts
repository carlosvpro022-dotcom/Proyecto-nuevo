export const QUEUES = {
  /** Propuestas aprobadas. */
  executions: 'ejecuciones',
  /** Avisos de Meta por procesar. */
  webhooks: 'avisos',
  /** Adjuntos de clientes por descargar. */
  files: 'archivos',
  /** Nombre de quien escribe por Messenger. */
  profiles: 'perfiles',
  /** Plantillas, catálogo, publicaciones y estado de la conexión. */
  library: 'biblioteca',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];
