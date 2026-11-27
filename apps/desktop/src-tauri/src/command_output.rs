use std::io::Read;
use std::process::{Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub struct CommandOutput {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

fn capture(mut pipe: impl Read) -> Vec<u8> {
    let mut bytes = Vec::new();
    let _ = pipe.by_ref().take(1024 * 1024).read_to_end(&mut bytes);
    let _ = std::io::copy(&mut pipe, &mut std::io::sink());
    bytes
}

pub fn run(command: &mut Command, timeout: Duration) -> Option<CommandOutput> {
    let mut child = command.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
    let stdout = child.stdout.take()?;
    let stderr = child.stderr.take()?;
    let (send, receive) = std::sync::mpsc::channel();
    let error_sender = send.clone();
    thread::spawn(move || { let _ = error_sender.send((false, capture(stderr))); });
    thread::spawn(move || { let _ = send.send((true, capture(stdout))); });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    let mut output = CommandOutput { status, stdout: Vec::new(), stderr: Vec::new() };
    for _ in 0..2 {
        let (is_stdout, value) = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok()?;
        if is_stdout { output.stdout = value; } else { output.stderr = value; }
    }
    Some(output)
}
