import { Injectable } from '@nestjs/common';

export interface OutboundAction {
  /** Identificador de la ejecución: sirve de clave para no repetirla. */
  executionId: string;
  kind: string;
  payload: Record<string, unknown>;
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

/** Fase 2: no hay ningún canal real conectado. */
@Injectable()
export class SimulatedGateway extends OutboundGateway {
  async deliver(action: OutboundAction): Promise<{ externalId: string }> {
    if (!action.kind.startsWith('simulado.')) throw new DestinationRejected('Destino no disponible');
    return { externalId: `simulado-${action.executionId}` };
  }
}
