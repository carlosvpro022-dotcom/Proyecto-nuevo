//! Lo que el otro extremo dice del video que recibe.
//!
//! Quien decodifica avisa cuando pierde el hilo: manda un PLI o un FIR, que
//! significan «necesito un fotograma completo». La biblioteca los consume sin
//! contarlo, asi que sin esta pieza la peticion se perdia y la imagen se
//! quedaba rota hasta el siguiente fotograma completo periodico, que con la
//! pantalla quieta puede no llegar nunca.
//!
//! No se consume nada: el paquete sigue su camino hacia los demas eslabones,
//! que tambien tienen derecho a verlo.

use std::collections::VecDeque;
use std::time::Instant;

use rtc::interceptor::{Interceptor, Packet, StreamInfo, TaggedPacket};
use rtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest;
use rtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use rtc::sansio::Protocol;
use rtc::shared::error::Error;
use tokio::sync::mpsc;

use crate::peer::PeerEvent;

/// Posicion en la cadena. Solo observa, asi que ninguna regla la condiciona.
pub(crate) const SLOT: usize = 14_000;

/// Avisa de las peticiones de fotograma completo.
pub(crate) struct KeyframeRequests {
    events: mpsc::Sender<PeerEvent>,
    entrantes: VecDeque<TaggedPacket>,
    salientes: VecDeque<TaggedPacket>,
}

impl KeyframeRequests {
    pub(crate) const fn new(events: mpsc::Sender<PeerEvent>) -> Self {
        Self {
            events,
            entrantes: VecDeque::new(),
            salientes: VecDeque::new(),
        }
    }
}

/// Si el paquete pide un fotograma completo.
fn pide_completo(packet: &Packet) -> bool {
    let Packet::Rtcp(paquetes) = packet else {
        return false;
    };
    paquetes.iter().any(|p| {
        let p = p.as_any();
        p.is::<PictureLossIndication>() || p.is::<FullIntraRequest>()
    })
}

impl Protocol<TaggedPacket, TaggedPacket, ()> for KeyframeRequests {
    type Rout = TaggedPacket;
    type Wout = TaggedPacket;
    type Eout = ();
    type Error = Error;
    type Time = Instant;

    fn handle_read(&mut self, msg: TaggedPacket) -> Result<(), Self::Error> {
        if pide_completo(&msg.message.packet) {
            // Si la cola esta llena se pierde el aviso y no pasa nada: el otro
            // extremo lo repite mientras le siga faltando la imagen.
            let _ = self.events.try_send(PeerEvent::KeyframeWanted);
        }
        self.entrantes.push_back(msg);
        Ok(())
    }

    fn poll_read(&mut self) -> Option<Self::Rout> {
        self.entrantes.pop_front()
    }

    fn handle_write(&mut self, msg: TaggedPacket) -> Result<(), Self::Error> {
        self.salientes.push_back(msg);
        Ok(())
    }

    fn poll_write(&mut self) -> Option<Self::Wout> {
        self.salientes.pop_front()
    }

    fn handle_timeout(&mut self, _now: Instant) -> Result<(), Self::Error> {
        Ok(())
    }

    fn poll_timeout(&mut self) -> Option<Self::Time> {
        None
    }
}

impl Interceptor for KeyframeRequests {
    fn bind_local_stream(&mut self, _info: &StreamInfo) {}
    fn unbind_local_stream(&mut self, _info: &StreamInfo) {}
    fn bind_remote_stream(&mut self, _info: &StreamInfo) {}
    fn unbind_remote_stream(&mut self, _info: &StreamInfo) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn solo_cuentan_las_peticiones_de_fotograma_completo() {
        assert!(pide_completo(&Packet::Rtcp(vec![Box::new(
            PictureLossIndication::default()
        )])));
        assert!(pide_completo(&Packet::Rtcp(vec![Box::new(
            FullIntraRequest::default()
        )])));
        assert!(!pide_completo(&Packet::Rtcp(vec![Box::new(
            rtc::rtcp::receiver_report::ReceiverReport::default()
        )])));
    }
}
