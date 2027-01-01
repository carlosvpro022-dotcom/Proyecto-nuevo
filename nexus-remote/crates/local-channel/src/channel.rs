//! Mensajes con tipo y tamano maximo sobre cualquier flujo de bytes.

use std::io::{self, ErrorKind, Write};
use std::marker::PhantomData;

use serde::Serialize;
use serde::de::DeserializeOwned;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use zeroize::Zeroizing;

use crate::error::{ChannelError, ChannelResult};

/// Bytes que ocupa el tamano delante de cada mensaje.
const HEADER: usize = 4;

/// Un extremo del canal: recibe `In` y envia `Out`, y nada mas.
///
/// `In` debe ser una enumeracion cerrada con `#[serde(deny_unknown_fields)]`: lo que
/// no encaja se rechaza y el canal deja de servir, porque ninguna de nuestras piezas
/// envia algo asi.
pub struct Channel<S, In, Out> {
    stream: S,
    limit: u32,
    header: [u8; HEADER],
    /// El mensaje que se esta leyendo, ya del tamano anunciado.
    body: Option<Zeroizing<Vec<u8>>>,
    /// Cuanto se ha leido de la cabecera o del mensaje.
    filled: usize,
    broken: bool,
    lists: PhantomData<fn(Out) -> In>,
}

impl<S, In, Out> Channel<S, In, Out>
where
    S: AsyncRead + AsyncWrite + Unpin,
    In: DeserializeOwned,
    Out: Serialize,
{
    /// Canal sobre `stream` en el que ningun mensaje pasa de `limit` bytes.
    pub const fn new(stream: S, limit: u32) -> Self {
        Self {
            stream,
            limit,
            header: [0; HEADER],
            body: None,
            filled: 0,
            broken: false,
            lists: PhantomData,
        }
    }

    /// El siguiente mensaje, o `None` si el otro extremo cerro.
    ///
    /// Se puede abandonar a medias (en un `select!`) sin perder nada: la llamada
    /// siguiente continua donde quedo.
    ///
    /// # Errors
    ///
    /// Si el mensaje no cabe, no esta en la lista o llega cortado. Despues de
    /// cualquiera de ellos el canal ya no sirve.
    pub async fn recv(&mut self) -> ChannelResult<Option<In>> {
        if self.broken {
            return Err(ChannelError::Broken);
        }
        let result = self.read_message().await;
        self.broken = result.is_err();
        result
    }

    async fn read_message(&mut self) -> ChannelResult<Option<In>> {
        if self.body.is_none() {
            while self.filled < HEADER {
                let n = read_some(&mut self.stream, &mut self.header[self.filled..]).await?;
                if n == 0 && self.filled == 0 {
                    return Ok(None);
                }
                self.advance(n)?;
            }
            // El tamano se mira antes de reservar memoria.
            let size = u32::from_le_bytes(self.header);
            check_size(u64::from(size), self.limit)?;
            self.body = Some(Zeroizing::new(vec![0; size as usize]));
            self.filled = 0;
        }
        while let Some(body) = self.body.as_mut().filter(|b| self.filled < b.len()) {
            let n = read_some(&mut self.stream, &mut body[self.filled..]).await?;
            self.advance(n)?;
        }
        self.filled = 0;
        let body = self.body.take().unwrap_or_default();
        // El motivo de serde cita el contenido, y por aqui pasan contrasenas.
        serde_json::from_slice(&body)
            .map(Some)
            .map_err(|_| ChannelError::Unknown)
    }

    const fn advance(&mut self, n: usize) -> ChannelResult<()> {
        if n == 0 {
            return Err(ChannelError::Truncated);
        }
        self.filled += n;
        Ok(())
    }

    /// Envia un mensaje entero.
    ///
    /// Al contrario que [`Self::recv`], no se debe abandonar a medias: si se hace,
    /// el canal queda inservible en lugar de enviar basura.
    ///
    /// # Errors
    ///
    /// Si el mensaje pasa del maximo, que no estropea el canal, o si falla la
    /// escritura.
    pub async fn send(&mut self, message: &Out) -> ChannelResult<()> {
        if self.broken {
            return Err(ChannelError::Broken);
        }
        let frame = encode(message, self.limit)?;
        self.broken = true;
        self.stream.write_all(&frame).await?;
        self.stream.flush().await?;
        self.broken = false;
        Ok(())
    }
}

/// Lee lo que haya. En Windows, que el otro extremo cierre llega como error.
async fn read_some<S: AsyncRead + Unpin>(stream: &mut S, into: &mut [u8]) -> io::Result<usize> {
    match stream.read(into).await {
        Err(error) if error.kind() == ErrorKind::BrokenPipe => Ok(0),
        other => other,
    }
}

const fn check_size(size: u64, limit: u32) -> ChannelResult<()> {
    if size == 0 || size > limit as u64 {
        return Err(ChannelError::Size { size, limit });
    }
    Ok(())
}

/// El mensaje con su tamano delante.
///
/// Se mide antes de escribirlo: asi la memoria se reserva una vez y no quedan copias
/// sin borrar de un bufer que fue creciendo.
fn encode<T: Serialize>(message: &T, limit: u32) -> ChannelResult<Zeroizing<Vec<u8>>> {
    let mut count = Count(0);
    serde_json::to_writer(&mut count, message).map_err(|_| ChannelError::Unknown)?;
    check_size(count.0, limit)?;
    let size = count.0 as u32;

    let mut frame = Zeroizing::new(Vec::with_capacity(HEADER + size as usize));
    frame.extend_from_slice(&size.to_le_bytes());
    serde_json::to_writer(&mut *frame, message).map_err(|_| ChannelError::Unknown)?;
    Ok(frame)
}

/// Cuenta los bytes sin guardarlos.
struct Count(u64);

impl Write for Count {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 += bytes.len() as u64;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use serde::{Deserialize, Serialize};
    use tokio::io::{AsyncWriteExt, DuplexStream, duplex};

    use super::*;

    #[derive(Debug, PartialEq, Serialize, Deserialize)]
    #[serde(tag = "order", rename_all = "snake_case", deny_unknown_fields)]
    enum Order {
        Ping,
        Type { text: String },
    }

    const LIMIT: u32 = 64;

    fn pair() -> (Channel<DuplexStream, Order, Order>, DuplexStream) {
        let (near, far) = duplex(1024);
        (Channel::new(near, LIMIT), far)
    }

    fn framed(body: &[u8]) -> Vec<u8> {
        let mut bytes = (body.len() as u32).to_le_bytes().to_vec();
        bytes.extend_from_slice(body);
        bytes
    }

    #[tokio::test]
    async fn messages_arrive_in_order_and_then_the_end() {
        let (near, far) = duplex(1024);
        let mut a = Channel::<_, Order, Order>::new(near, LIMIT);
        let mut b = Channel::<_, Order, Order>::new(far, LIMIT);
        let text = Order::Type {
            text: "ñ 1".to_owned(),
        };
        a.send(&Order::Ping).await.unwrap();
        a.send(&text).await.unwrap();
        assert_eq!(b.recv().await.unwrap(), Some(Order::Ping));
        assert_eq!(b.recv().await.unwrap(), Some(text));
        drop(a);
        assert_eq!(b.recv().await.unwrap(), None);
    }

    #[tokio::test]
    async fn an_order_outside_the_list_is_refused_and_ends_the_channel() {
        for body in [
            r#"{"order":"run","program":"cmd"}"#,
            r#"{"order":"type","text":"a","as_admin":true}"#,
            r#"{"order":"ping"} extra"#,
            "no es json",
            "\u{0}",
        ] {
            let (mut channel, mut far) = pair();
            far.write_all(&framed(body.as_bytes())).await.unwrap();
            far.write_all(&framed(br#"{"order":"ping"}"#))
                .await
                .unwrap();
            assert!(
                matches!(channel.recv().await, Err(ChannelError::Unknown)),
                "{body}"
            );
            assert!(matches!(channel.recv().await, Err(ChannelError::Broken)));
            assert!(matches!(
                channel.send(&Order::Ping).await,
                Err(ChannelError::Broken)
            ));
        }
    }

    #[tokio::test]
    async fn a_size_out_of_range_is_refused_before_reading_the_message() {
        for size in [0, LIMIT + 1, u32::MAX] {
            let (mut channel, mut far) = pair();
            far.write_all(&size.to_le_bytes()).await.unwrap();
            assert!(matches!(
                channel.recv().await,
                Err(ChannelError::Size { .. })
            ));
            assert!(channel.body.is_none(), "no debe reservar memoria");
        }
    }

    #[tokio::test]
    async fn the_limit_is_exact_and_passing_it_does_not_break_the_channel() {
        let (near, far) = duplex(1024);
        let mut a = Channel::<_, Order, Order>::new(near, LIMIT);
        let mut b = Channel::<_, Order, Order>::new(far, LIMIT);
        let empty = encode(
            &Order::Type {
                text: String::new(),
            },
            LIMIT,
        )
        .unwrap()
        .len()
            - HEADER;
        let fits = Order::Type {
            text: "x".repeat(LIMIT as usize - empty),
        };
        let too_big = Order::Type {
            text: "x".repeat(LIMIT as usize - empty + 1),
        };
        assert!(matches!(
            a.send(&too_big).await,
            Err(ChannelError::Size { .. })
        ));
        a.send(&fits).await.unwrap();
        assert_eq!(b.recv().await.unwrap(), Some(fits));
    }

    #[tokio::test]
    async fn a_message_cut_short_is_an_error_and_not_an_end() {
        let whole = framed(br#"{"order":"ping"}"#);
        for cut in 1..whole.len() {
            let (mut channel, mut far) = pair();
            far.write_all(&whole[..cut]).await.unwrap();
            drop(far);
            assert!(
                matches!(channel.recv().await, Err(ChannelError::Truncated)),
                "cortado en {cut}"
            );
        }
    }

    #[tokio::test]
    async fn leaving_a_read_halfway_loses_nothing() {
        let (mut channel, mut far) = pair();
        for byte in framed(br#"{"order":"ping"}"#) {
            // `biased` mira primero la lectura: se queda a medias y se abandona.
            tokio::select! {
                biased;
                early = channel.recv() => panic!("llego antes de tiempo: {early:?}"),
                () = std::future::ready(()) => {}
            }
            far.write_all(&[byte]).await.unwrap();
        }
        assert_eq!(channel.recv().await.unwrap(), Some(Order::Ping));
    }

    #[tokio::test]
    async fn leaving_a_write_halfway_ends_the_channel() {
        let (near, _far) = duplex(4);
        let mut channel = Channel::<_, Order, Order>::new(near, LIMIT);
        tokio::select! {
            biased;
            _ = channel.send(&Order::Ping) => panic!("no cabia"),
            () = std::future::ready(()) => {}
        }
        assert!(matches!(
            channel.send(&Order::Ping).await,
            Err(ChannelError::Broken)
        ));
    }

    #[tokio::test]
    async fn an_error_never_repeats_what_was_written() {
        let (mut channel, mut far) = pair();
        far.write_all(&framed(br#"{"order":"secreto-1234"}"#))
            .await
            .unwrap();
        let error = channel.recv().await.unwrap_err();
        assert!(!format!("{error} {error:?}").contains("1234"));
    }
}
