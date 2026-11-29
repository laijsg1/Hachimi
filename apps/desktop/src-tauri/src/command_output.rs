use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

pub type StderrRing = Arc<Mutex<VecDeque<String>>>;

pub fn push_stderr_line(ring: &mut VecDeque<String>, raw: &str) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    if ring.len() >= 20 {
        ring.pop_front();
    }
    let truncated: String = trimmed.chars().take(512).collect();
    ring.push_back(truncated);
}

pub fn capture_stderr(child: &mut Child) -> (StderrRing, Option<JoinHandle<()>>) {
    let buffer = Arc::new(Mutex::new(VecDeque::with_capacity(20)));
    let handle = child.stderr.take().map(|stderr| {
        let target = Arc::clone(&buffer);
        thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.by_ref().take(4096).read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if let Ok(mut guard) = target.lock() {
                            push_stderr_line(&mut guard, &line);
                        }
                    }
                }
            }
        })
    });
    (buffer, handle)
}

pub fn format_startup_error(message: &str, buffer: &StderrRing) -> String {
    let Ok(guard) = buffer.lock() else {
        return message.into();
    };
    if guard.is_empty() {
        return message.into();
    }
    let tail: Vec<&str> = guard.iter().map(String::as_str).collect();
    format!("{message}\n{}", tail.join("\n"))
}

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
