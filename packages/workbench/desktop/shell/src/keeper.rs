// desktop/shell/src/keeper.rs — the process that outlives the shell, to kill
// the WebKit helpers it leaves behind.
//
// The shell stops neither WebKitWebProcess nor WebKitNetworkProcess: each is
// meant to exit when its socket to the shell closes. One that does not is
// adopted by the session and runs on with no window, and a web process left
// that way held four cores for days. No code in the shell can prevent it,
// because a signal or a crash ends the shell before any of it runs.
//
// So on Linux `main` forks before anything else. The child is the shell. The
// parent is the keeper: a subreaper, so what the shell orphans becomes its
// child rather than the session's. It passes on the signals a launcher sends
// the pid it started, and once the shell is gone it gives the helpers GRACE to
// leave and kills the ones still there.
//
// Only a direct child named WebKit* is killed. A browser `xdg-open` started,
// `capture` and an API the tray started are adopted too, and are left running.
//
// A SIGKILL to the keeper itself is the one exit this does not cover: the
// shell runs on with nothing keeping it.
//
// The fork is first in `main` because a fork carries only the calling thread
// into the child, and GTK starts threads.

use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

use libc::{c_int, pid_t};

// How long a helper has to leave by itself. One mid-write to the page's
// storage is not cut off; a stuck one costs a quit this much.
const GRACE: Duration = Duration::from_secs(2);

// A killed helper is gone in milliseconds. This bounds the wait for one the
// kernel cannot end, so the keeper never becomes the process left behind.
const REAP: Duration = Duration::from_secs(2);

const PASSED: [c_int; 4] = [libc::SIGTERM, libc::SIGINT, libc::SIGHUP, libc::SIGQUIT];

static SHELL: AtomicI32 = AtomicI32::new(0);

extern "C" fn pass(signal: c_int) {
    let shell = SHELL.load(Ordering::Relaxed);
    // Pid 0 is the whole process group, the keeper included.
    if shell > 0 {
        unsafe { libc::kill(shell, signal) };
    }
}

/// Fork into keeper and shell. Returns in the shell; the keeper exits with
/// the shell's status once the helpers are gone.
pub fn keep() {
    let shell = unsafe {
        let mut passed: libc::sigset_t = std::mem::zeroed();
        let mut before: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut passed);
        for signal in PASSED {
            libc::sigaddset(&mut passed, signal);
        }
        // Held across the fork: one arriving before the keeper knows the
        // shell's pid would end the keeper and leave the shell running.
        libc::sigprocmask(libc::SIG_BLOCK, &passed, &mut before);
        libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1 as libc::c_ulong);

        let shell = libc::fork();
        if shell > 0 {
            SHELL.store(shell, Ordering::Relaxed);
            for signal in PASSED {
                libc::signal(signal, pass as extern "C" fn(c_int) as libc::sighandler_t);
            }
        } else if shell < 0 {
            eprintln!("workbench: no keeper ({}), so a WebKit helper may outlive this shell", std::io::Error::last_os_error());
            libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 0 as libc::c_ulong);
        }
        // In the shell too: a blocked signal stays blocked in every process it
        // starts, and the API would never see the SIGTERM that stops it.
        libc::sigprocmask(libc::SIG_SETMASK, &before, std::ptr::null_mut());
        shell
    };
    if shell <= 0 {
        return;
    }
    let code = wait_for(shell);
    sweep();
    std::process::exit(code);
}

// Every child is waited for, not the shell alone: a subreaper is the parent of
// whatever the shell orphans, and one it never waited for stays a zombie.
fn wait_for(shell: pid_t) -> i32 {
    loop {
        let mut status = 0;
        let pid = unsafe { libc::waitpid(-1, &mut status, 0) };
        if pid == shell {
            return if libc::WIFEXITED(status) { libc::WEXITSTATUS(status) } else { 128 + libc::WTERMSIG(status) };
        }
        if pid < 0 && std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            return 1;
        }
    }
}

fn sweep() {
    let keeper = unsafe { libc::getpid() };
    let gone = Instant::now();
    let mut killed: Vec<pid_t> = Vec::new();
    loop {
        while unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) } > 0 {}
        let left = helpers(keeper);
        let waited = gone.elapsed();
        if left.is_empty() || waited >= GRACE + REAP {
            return;
        }
        if waited >= GRACE {
            for (pid, name) in left {
                if !killed.contains(&pid) {
                    eprintln!("workbench: {name} ({pid}) outlived the shell and was killed");
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                    killed.push(pid);
                }
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// The WebKit helpers that are children of `parent`, zombies left out.
fn helpers(parent: pid_t) -> Vec<(pid_t, String)> {
    let Ok(processes) = std::fs::read_dir("/proc") else { return Vec::new() };
    processes
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse::<pid_t>().ok())
        .filter_map(|pid| {
            let line = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            let (name, state, of) = stat(&line)?;
            (of == parent && state != 'Z' && name.starts_with("WebKit")).then(|| (pid, name.to_string()))
        })
        .collect()
}

/// Name, state and parent from a `/proc/<pid>/stat` line: `pid (name) state
/// ppid …`. The name ends at the LAST `)`, since a process may put one in its
/// own name.
fn stat(line: &str) -> Option<(&str, char, pid_t)> {
    let open = line.find('(')?;
    let close = line.rfind(')')?;
    let name = line.get(open + 1..close)?;
    let mut rest = line.get(close + 1..)?.split_ascii_whitespace();
    let state = rest.next()?.chars().next()?;
    let parent = rest.next()?.parse().ok()?;
    Some((name, state, parent))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_name_state_and_parent() {
        let line = "2804060 (WebKitWebProces) S 2803987 7228 7228 0 -1 4194304 1 0";
        assert_eq!(stat(line), Some(("WebKitWebProces", 'S', 2803987)));
    }

    #[test]
    fn a_name_may_hold_spaces_and_parentheses() {
        let line = "41 (Web Content) (x)) R 7 7 7 0 -1";
        assert_eq!(stat(line), Some(("Web Content) (x)", 'R', 7)));
    }

    #[test]
    fn a_cut_line_is_none() {
        assert_eq!(stat(""), None);
        assert_eq!(stat("41 (name"), None);
        assert_eq!(stat("41 (name) S"), None);
        assert_eq!(stat("41 (name) S x"), None);
    }

    #[test]
    fn finds_no_helper_under_a_process_with_none() {
        assert!(helpers(unsafe { libc::getpid() }).is_empty());
    }
}
