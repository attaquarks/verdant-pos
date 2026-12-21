#![cfg(windows)]
//! Fixture recovery store. SQLite contains only scope metadata and current-user
//! DPAPI ciphertext. Never add a plaintext fallback or store session secrets.
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::{fs, path::Path, ptr, time::Duration};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
};

const ERROR: &str = "Protected fixture storage is unavailable.";
const MAX: usize = 32768;
type Result<T> = std::result::Result<T, &'static str>;

pub fn valid_scope(v: &str) -> bool {
    fn uuid(v: &[u8]) -> bool {
        v.len() == 36 && v.iter().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) { *b == b'-' }
            else { b.is_ascii_digit() || (b'a'..=b'f').contains(b) }
        }) && (b'1'..=b'8').contains(&v[14]) && b"89ab".contains(&v[19])
    }
    v.split_once(':').is_some_and(|(user, shop)| uuid(user.as_bytes()) && uuid(shop.as_bytes()))
}

fn open(dir: &Path, scope: &str) -> Result<Connection> {
    if !valid_scope(scope) { return Err(ERROR); }
    fs::create_dir_all(dir).map_err(|_| ERROR)?;
    let conn = Connection::open(dir.join("fixture-recovery-v1.sqlite")).map_err(|_| ERROR)?;
    conn.busy_timeout(Duration::from_secs(5)).map_err(|_| ERROR)?;
    // FULL sync plus rollback-journal directory sync on supported filesystems.
    let mode: String = conn.query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0)).map_err(|_| ERROR)?;
    if mode != "delete" { return Err(ERROR); }
    conn.execute_batch("PRAGMA synchronous=EXTRA; PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS recovery(scope TEXT PRIMARY KEY, sealed BLOB NOT NULL
            CHECK(length(sealed) BETWEEN 1 AND 65536));").map_err(|_| ERROR)?;
    Ok(conn)
}

fn dpapi(input: &[u8], scope: &str, seal: bool) -> Result<Vec<u8>> {
    if input.is_empty() || input.len() > 65536 { return Err(ERROR); }
    // DPAPI takes a blob with a mutable pointer even for input. Keep owned
    // copies alive for the call and never set CRYPTPROTECT_LOCAL_MACHINE.
    let mut bytes = input.to_vec();
    let mut entropy = format!("verdant-pos-fixture/recovery/v1/{scope}").into_bytes();
    let input = CRYPT_INTEGER_BLOB { cbData: bytes.len() as u32, pbData: bytes.as_mut_ptr() };
    let entropy = CRYPT_INTEGER_BLOB { cbData: entropy.len() as u32, pbData: entropy.as_mut_ptr() };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: ptr::null_mut() };
    // SAFETY: The blobs point to live buffers of the declared sizes. DPAPI
    // allocates output with LocalAlloc and we release it on every outcome.
    unsafe {
        let ok = if seal {
            CryptProtectData(&input, ptr::null(), &entropy, ptr::null_mut(), ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output)
        } else {
            CryptUnprotectData(&input, ptr::null_mut(), &entropy, ptr::null_mut(), ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output)
        };
        let limit = if seal { 65536 } else { MAX };
        let data = if ok != 0 && !output.pbData.is_null() && (1..=limit).contains(&(output.cbData as usize)) {
            Ok(std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec())
        } else { Err(ERROR) };
        if !output.pbData.is_null() { LocalFree(output.pbData.cast()); }
        data
    }
}

fn read_row(conn: &Connection, scope: &str) -> Result<Option<String>> {
    let sealed = conn.query_row("SELECT sealed FROM recovery WHERE scope=?1", [scope], |r| r.get::<_, Vec<u8>>(0))
        .optional().map_err(|_| ERROR)?;
    sealed.map(|value| String::from_utf8(dpapi(&value, scope, false)?).map_err(|_| ERROR)).transpose()
}

pub fn read(dir: &Path, scope: &str) -> Result<Option<String>> {
    read_row(&open(dir, scope)?, scope)
}

pub fn compare_and_swap(dir: &Path, scope: &str, expected: Option<&str>, replacement: Option<&str>) -> Result<bool> {
    if expected.is_none() && replacement.is_none() || [expected, replacement].into_iter().flatten()
        .any(|s| s.is_empty() || s.len() > MAX) { return Err(ERROR); }
    let mut conn = open(dir, scope)?;
    // Acquire the SQLite write lock before reading, not after. Two app
    // processes cannot both reserve the same scope or clear a newer entry.
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|_| ERROR)?;
    if read_row(&tx, scope)?.as_deref() != expected { return Ok(false); }
    if let Some(value) = replacement {
        let sealed = dpapi(value.as_bytes(), scope, true)?;
        tx.execute("INSERT INTO recovery(scope,sealed) VALUES (?1,?2)
            ON CONFLICT(scope) DO UPDATE SET sealed=excluded.sealed", params![scope, sealed]).map_err(|_| ERROR)?;
    } else {
        tx.execute("DELETE FROM recovery WHERE scope=?1", [scope]).map_err(|_| ERROR)?;
    }
    tx.commit().map_err(|_| ERROR)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::{BufRead, BufReader, Write}, process::{Command, Stdio}, sync::mpsc, thread, time::{SystemTime, UNIX_EPOCH}};
    const SCOPE: &str = "123e4567-e89b-42d3-a456-426614174000:123e4567-e89b-42d3-a456-426614174001";
    const OTHER: &str = "123e4567-e89b-42d3-a456-426614174000:123e4567-e89b-42d3-a456-426614174002";
    const SAMPLE: &str = "Synthetic-only fixture transaction payload; must not be in the SQLite file.";
    struct Scratch(std::path::PathBuf);
    impl Scratch {
        fn new() -> Self {
            let seq = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let path = std::env::temp_dir().join(format!("verdant-recovery-{}-{seq}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Scratch { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }

    #[test]
    fn protected_reopen_and_stale_compare() {
        let dir = Scratch::new();
        assert!(!valid_scope("../not-a-scope"));
        assert!(compare_and_swap(&dir.0, SCOPE, None, Some(SAMPLE)).unwrap());
        assert!(!compare_and_swap(&dir.0, SCOPE, None, Some("new")).unwrap());
        assert_eq!(read(&dir.0, SCOPE).unwrap().as_deref(), Some(SAMPLE));
        assert_eq!(read(&dir.0, OTHER).unwrap(), None);
        let disk = fs::read(dir.0.join("fixture-recovery-v1.sqlite")).unwrap();
        assert!(!disk.windows(SAMPLE.len()).any(|s| s == SAMPLE.as_bytes()));
        let sealed = dpapi(SAMPLE.as_bytes(), SCOPE, true).unwrap();
        assert!(dpapi(&sealed, OTHER, false).is_err());
        assert!(compare_and_swap(&dir.0, SCOPE, Some(SAMPLE), Some("confirmed")).unwrap());
        assert!(!compare_and_swap(&dir.0, SCOPE, Some(SAMPLE), None).unwrap());
        assert!(compare_and_swap(&dir.0, SCOPE, Some("confirmed"), None).unwrap());
        assert_eq!(read(&dir.0, SCOPE).unwrap(), None);
    }

    #[test]
    #[ignore = "launched as a disposable child and killed by the recovery test"]
    fn recovery_child() {
        let dir = std::env::var_os("VERDANT_DISPOSABLE_RECOVERY_DIR").expect("test parent directory");
        assert!(compare_and_swap(Path::new(&dir), SCOPE, None, Some(SAMPLE)).unwrap());
        println!("VERDANT_TEST_RESERVATION_COMMITTED");
        std::io::stdout().flush().unwrap();
        thread::sleep(Duration::from_secs(60));
    }

    #[test]
    fn survives_process_termination_and_blocks_a_second_reservation() {
        let dir = Scratch::new();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "tests::recovery_child", "--nocapture"])
            .env("VERDANT_DISPOSABLE_RECOVERY_DIR", &dir.0)
            .stdout(Stdio::piped()).spawn().unwrap();
        let out = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        let reader = thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(std::result::Result::ok) {
                if line.ends_with("VERDANT_TEST_RESERVATION_COMMITTED") { let _ = tx.send(()); break; }
            }
        });
        let reserved = rx.recv_timeout(Duration::from_secs(20));
        let killed = child.kill();
        child.wait().unwrap();
        reader.join().unwrap();
        reserved.expect("child did not commit the test reservation");
        killed.expect("child did not stay alive until termination");
        assert_eq!(read(&dir.0, SCOPE).unwrap().as_deref(), Some(SAMPLE));
        assert!(!compare_and_swap(&dir.0, SCOPE, None, Some("another transaction")).unwrap());
    }

    #[test]
    fn competing_connections_do_not_both_reserve() {
        let dir = Scratch::new();
        assert_eq!(read(&dir.0, SCOPE).unwrap(), None);
        let gate = std::sync::Barrier::new(2);
        let (a, b) = thread::scope(|threads| {
            let reserve = |value| { gate.wait(); compare_and_swap(&dir.0, SCOPE, None, Some(value)).unwrap() };
            let a = threads.spawn(move || reserve("a"));
            let b = threads.spawn(move || reserve("b"));
            (a.join().unwrap(), b.join().unwrap())
        });
        assert_ne!(a, b);
    }
}
