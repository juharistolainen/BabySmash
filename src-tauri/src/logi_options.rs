//! Pauses Logi Options+ while Baby Lock is on (macOS).
//!
//! Options+ reads its special keys (screenshot, mic mute, dictation, emoji, …)
//! over a private HID++ channel and performs the actions itself, so they never
//! pass through our event tap. Stopping its per-user agent is the only way to
//! block them from here, and needs no admin rights.

use std::io;
use std::os::unix::process::CommandExt;
use std::process::{ChildStdin, Command, Stdio};
use std::thread;

const LABEL: &str = "com.logi.cp-dev-mgr";
const PLIST: &str = "/Library/LaunchAgents/com.logi.optionsplus.plist";

/// Stops the agent, waits for stdin to close, then starts it again. Does
/// nothing if the agent isn't loaded, so we never start one the user disabled.
const SCRIPT: &str = r#"
domain="gui/$(id -u)"
launchctl print "$domain/$1" >/dev/null 2>&1 || exit 0
launchctl bootout "$domain/$1"
cat >/dev/null
# launchd can refuse for a moment while the old instance is still exiting.
for _ in $(seq 40); do
  launchctl bootstrap "$domain" "$2" 2>/dev/null && exit 0
  sleep 0.5
done
echo "BabySmash: could not restart $1" >&2
exit 1
"#;

/// Options+ stays paused while this lives. The helper process resumes it when
/// our end of the pipe closes, which also covers crashes and force quits.
pub struct Paused {
    _stdin: Option<ChildStdin>,
}

pub fn pause() -> io::Result<Paused> {
    pause_agent(LABEL, PLIST)
}

fn pause_agent(label: &str, plist: &str) -> io::Result<Paused> {
    // `lockf` queues helpers, so unlocking and quickly relocking can't overlap.
    let mut child = Command::new("/usr/bin/lockf")
        .arg("-k")
        .arg(std::env::temp_dir().join(format!("babysmash-{label}.lock")))
        .args(["/bin/sh", "-c", SCRIPT, "sh", label, plist])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        // Own process group: Ctrl+C in a dev terminal must not kill the helper.
        .process_group(0)
        .spawn()?;
    let stdin = child.stdin.take();
    // Reap the helper once it finishes.
    thread::spawn(move || child.wait());
    Ok(Paused { _stdin: stdin })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn launchctl(args: &[&str]) -> bool {
        Command::new("launchctl")
            .args(args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success()
    }

    fn wait_loaded(target: &str, loaded: bool) -> bool {
        (0..50).any(|_| {
            thread::sleep(Duration::from_millis(100));
            launchctl(&["print", target]) == loaded
        })
    }

    /// Uses a throwaway agent, never the real Options+. Needs a GUI login:
    /// `cargo test -- --ignored`
    #[test]
    #[ignore]
    fn pauses_and_resumes_agent() {
        let label = "com.babysmash.test-agent";
        let path = std::env::temp_dir().join("com.babysmash.test-agent.plist");
        std::fs::write(
            &path,
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
                <key>Label</key><string>{label}</string>
                <key>ProgramArguments</key><array><string>/bin/sleep</string><string>600</string></array>
                <key>RunAtLoad</key><true/></dict></plist>"#
            ),
        )
        .unwrap();
        let plist = path.to_str().unwrap();
        let uid = Command::new("id").arg("-u").output().unwrap().stdout;
        let domain = format!("gui/{}", String::from_utf8(uid).unwrap().trim());
        let target = format!("{domain}/{label}");
        assert!(launchctl(&["bootstrap", &domain, plist]));

        let first = pause_agent(label, plist).unwrap();
        let paused = wait_loaded(&target, false);
        // Quick unlock + relock must still end up paused.
        drop(first);
        let second = pause_agent(label, plist).unwrap();
        thread::sleep(Duration::from_secs(3));
        let repaused = wait_loaded(&target, false);
        drop(second);
        let resumed = wait_loaded(&target, true);

        launchctl(&["bootout", &target]);
        let _ = std::fs::remove_file(path);
        assert!(paused && repaused && resumed, "{paused} {repaused} {resumed}");
    }
}
