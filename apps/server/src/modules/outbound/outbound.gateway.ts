export interface OutboundAction {
  /** Identificador de la ejecución: sirve de clave para no repetirla. */
  executionId: string;
  kind: string;
  payload: Record<string, unknown>;
  /** Respuesta fuera de las 24 h: Messenger exige marcarla como escrita por una persona. */
  lateReply: boolean;
}

/** El destino contestó que no: se sabe que no salió nada. */
export class DestinationRejected extends Error {}

/**
 * ÚNICA puerta de salida al exterior. Solo existe en el worker y solo la llama
 * la ejecución de propuestas aprobadas; `test/outbound-boundary.test.ts` lo vigila.
 *
 * Contrato: devolver el identificador externo es éxito; `DestinationRejected`
 * es un rechazo seguro; cualquier otro error significa «no se sabe si salió».
 */
export abstract class OutboundGateway {
  abstract deliver(action: OutboundAction): Promise<{ externalId: string }>;
}
