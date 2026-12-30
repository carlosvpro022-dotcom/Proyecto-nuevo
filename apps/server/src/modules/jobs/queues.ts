export const QUEUES = {
  /** Propuestas aprobadas. */
  executions: 'ejecuciones',
  /** Avisos de Meta por procesar. */
  webhooks: 'avisos',
  /** Adjuntos de clientes por descargar. */
  files: 'archivos',
  /** Plantillas, catálogo y estado de la conexión. */
  library: 'biblioteca',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];
