/** Lo que usamos de los avisos de WhatsApp. Todo es opcional: lo escribe un tercero. */
export interface WebhookBody {
  object?: string;
  entry?: Array<{ changes?: Array<{ field?: string; value?: WebhookValue }> }>;
}
export interface WebhookValue {
  metadata?: { phone_number_id?: string };
  contacts?: Array<{ wa_id?: string; user_id?: string; profile?: { name?: string } }>;
  messages?: InboundMessage[];
  statuses?: InboundStatus[];
  /** El cliente detuvo o reanudó las promociones desde WhatsApp. */
  user_preferences?: Array<{ wa_id?: string; user_id?: string; category?: string; value?: string; timestamp?: number | string }>;
}
export interface InboundMedia {
  id?: string;
  mime_type?: string;
  caption?: string;
  filename?: string;
}
export interface InboundMessage {
  id?: string;
  from?: string;
  from_user_id?: string;
  group_id?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  image?: InboundMedia;
  video?: InboundMedia;
  audio?: InboundMedia;
  document?: InboundMedia;
  sticker?: InboundMedia;
  location?: { name?: string; address?: string };
  contacts?: unknown[];
  reaction?: { message_id?: string; emoji?: string };
  context?: { id?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
  order?: { text?: string };
  /** Solo en el mensaje que abre la conversación desde un anuncio. */
  referral?: { source_type?: string; source_id?: string; headline?: string; ctwa_clid?: string };
  system?: { body?: string; type?: string; wa_id?: string; user_id?: string; previous_user_id?: string };
}
export interface InboundStatus {
  id?: string;
  status?: string;
  timestamp?: string;
  recipient_id?: string;
  recipient_user_id?: string;
  /** El identificador de nuestra ejecución, tal como lo enviamos. */
  biz_opaque_callback_data?: string;
  pricing?: { billable?: boolean; category?: string };
  errors?: Array<{ code?: number; title?: string; message?: string; error_data?: { details?: string } }>;
}
