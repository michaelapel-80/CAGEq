//! Who may change the registry keys setup works on: finding endpoint effects keys that let
//! ordinary programs in, and closing them again.
//!
//! Versions up to 0.25.2 stripped the access list off an endpoint's `FxProperties` key when they
//! attached or detached, which gave every local program full control over it: which effects the
//! audio service loads there, and who may change that from then on. Updating the app doesn't undo
//! it, and whoever used the opening may have left access of their own behind, so this looks for
//! both. What a key *should* allow is what its endpoint key allows: Windows' own effects keys
//! inherit exactly that, and CAGEq never touched the endpoint keys.
//!
//! Everything here opens keys without following registry links, and changes one key at a time. A
//! key anyone could write to may hold a link pointing elsewhere, and following it from the
//! elevated helper would hand out access to whatever it points at.

use std::ffi::c_void;
use std::io;

use winreg::RegKey;
use winreg::enums::{KEY_READ, KEY_SET_VALUE};

const READ_CONTROL: u32 = 0x0002_0000;
const DELETE: u32 = 0x0001_0000;
const WRITE_DAC: u32 = 0x0004_0000;
const WRITE_OWNER: u32 = 0x0008_0000;
const KEY_CREATE_SUB_KEY: u32 = 0x0004;
const KEY_CREATE_LINK: u32 = 0x0020;
const GENERIC_ALL: u32 = 0x1000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const REG_OPTION_OPEN_LINK: u32 = 0x0008;
const OWNER_SECURITY_INFORMATION: u32 = 0x0000_0001;
const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
/// Subkey levels looked at. Windows' own go two deep.
const MAX_DEPTH: u32 = 8;

type Ptr = *mut c_void;

#[link(name = "advapi32")]
unsafe extern "system" {
    fn RegGetKeySecurity(key: Ptr, info: u32, sd: Ptr, size: *mut u32) -> u32;
    fn RegSetKeySecurity(key: Ptr, info: u32, sd: Ptr) -> u32;
    fn GetSecurityDescriptorOwner(sd: Ptr, owner: *mut Ptr, defaulted: *mut i32) -> i32;
    fn GetSecurityDescriptorDacl(sd: Ptr, present: *mut i32, dacl: *mut Ptr, defaulted: *mut i32) -> i32;
    fn GetAce(acl: Ptr, index: u32, ace: *mut Ptr) -> i32;
    fn GetLengthSid(sid: Ptr) -> u32;
    fn ConvertSecurityDescriptorToStringSecurityDescriptorW(
        sd: Ptr,
        revision: u32,
        info: u32,
        text: *mut *mut u16,
        len: *mut u32,
    ) -> i32;
    fn OpenProcessToken(process: Ptr, access: u32, token: *mut Ptr) -> i32;
    fn LookupPrivilegeValueW(system: *const u16, name: *const u16, luid: *mut Luid) -> i32;
    fn AdjustTokenPrivileges(
        token: Ptr,
        disable_all: i32,
        new_state: *const TokenPrivileges,
        buffer_len: u32,
        previous: *mut TokenPrivileges,
        return_len: *mut u32,
    ) -> i32;
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> Ptr;
    fn CloseHandle(h: Ptr) -> i32;
    fn LocalFree(p: Ptr) -> Ptr;
}
#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtDeleteKey(key: Ptr) -> i32;
}

#[repr(C)]
struct Luid {
    low: u32,
    high: i32,
}
/// `TOKEN_PRIVILEGES` with exactly one entry. The fields are written for the OS, never read back.
#[allow(dead_code)]
#[repr(C)]
struct TokenPrivileges {
    count: u32,
    luid: Luid,
    attributes: u32,
}

/// A security identifier in its binary form.
type Sid = Vec<u8>;

/// Who owns a key and what its access list grants. `grants` is `None` when there is no access list
/// at all, which means everyone may do anything.
struct Access {
    owner: Sid,
    grants: Option<Vec<(Sid, u32)>>,
}

/// SYSTEM, the two service accounts, Administrators and individual Windows services (which
/// includes TrustedInstaller): anyone running as one of these is past needing our help.
fn trusted(sid: &[u8]) -> bool {
    // Revision, sub-authority count, 48-bit authority (5 = NT), then 32-bit sub-authorities.
    if sid.len() < 12 || sid[2..8] != [0, 0, 0, 0, 0, 5] {
        return false;
    }
    let sub = |i: usize| sid.get(8 + 4 * i..12 + 4 * i).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
    match sub(0) {
        Some(18..=20) => sid[1] == 1,
        Some(32) => sub(1) == Some(544),
        Some(80) => true,
        _ => false,
    }
}

fn is_system(sid: &[u8]) -> bool {
    sid == [1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0]
}

/// The rights in `mask` that change a key, or who may change it.
fn write_rights(mask: u32) -> u32 {
    let mut m = mask;
    if m & GENERIC_ALL != 0 {
        m |= KEY_SET_VALUE | KEY_CREATE_SUB_KEY | KEY_CREATE_LINK | DELETE | WRITE_DAC | WRITE_OWNER;
    }
    if m & GENERIC_WRITE != 0 {
        m |= KEY_SET_VALUE | KEY_CREATE_SUB_KEY;
    }
    m & (KEY_SET_VALUE | KEY_CREATE_SUB_KEY | KEY_CREATE_LINK | DELETE | WRITE_DAC | WRITE_OWNER)
}

/// Whether `key` lets anyone untrusted (and not in `also_trust`) do more than its `endpoint` key
/// does. Compared with the endpoint rather than judged by the entries' "inherited" mark, which
/// whoever writes an entry can set at will; and Windows lets users set values on some builds.
fn exposes(key: &Access, endpoint: &Access, also_trust: &[Sid]) -> bool {
    let ok = |sid: &Sid| trusted(sid) || also_trust.contains(sid);
    let Some(grants) = &key.grants else { return true };
    if !ok(&key.owner) {
        return true; // an owner can always change the access list
    }
    grants.iter().filter(|(sid, _)| !ok(sid)).any(|(sid, mask)| {
        let allowed = endpoint
            .grants
            .iter()
            .flatten()
            .filter(|(s, _)| s == sid)
            .fold(0, |sum, (_, m)| sum | write_rights(*m));
        write_rights(*mask) & !allowed != 0
    })
}

fn check(rc: u32) -> io::Result<()> {
    if rc == 0 { Ok(()) } else { Err(io::Error::from_raw_os_error(rc as i32)) }
}

/// The key's security descriptor (self-relative; `u32`s for its alignment).
fn descriptor(key: &RegKey, info: u32) -> io::Result<Vec<u32>> {
    let mut size = 0u32;
    // SAFETY: a first call with no buffer only reports the size; the second gets that much.
    unsafe { RegGetKeySecurity(key.raw_handle().cast(), info, std::ptr::null_mut(), &mut size) };
    let mut sd = vec![0u32; (size as usize).div_ceil(4).max(8)];
    size = (sd.len() * 4) as u32;
    check(unsafe { RegGetKeySecurity(key.raw_handle().cast(), info, sd.as_mut_ptr().cast(), &mut size) })?;
    Ok(sd)
}

/// # Safety
/// `sid` must point to a valid SID.
unsafe fn sid_bytes(sid: Ptr) -> Sid {
    unsafe { std::slice::from_raw_parts(sid.cast::<u8>(), GetLengthSid(sid) as usize).to_vec() }
}

/// # Safety
/// `sd` must point to a valid security descriptor.
unsafe fn parse(sd: Ptr) -> io::Result<Access> {
    const ACCESS_ALLOWED: u8 = 0;
    const ACCESS_ALLOWED_CALLBACK: u8 = 9;
    let (mut owner, mut dacl) = (std::ptr::null_mut(), std::ptr::null_mut());
    let (mut present, mut defaulted) = (0, 0);
    // SAFETY: the callee keeps to the valid descriptor it was given; every pointer it hands out
    // points into that, and both kinds of entry read here have their mask at 4 and SID at 8.
    unsafe {
        if GetSecurityDescriptorOwner(sd, &mut owner, &mut defaulted) == 0
            || GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let owner = if owner.is_null() { Vec::new() } else { sid_bytes(owner) };
        if present == 0 || dacl.is_null() {
            return Ok(Access { owner, grants: None });
        }
        let count = dacl.cast::<u16>().add(2).read_unaligned(); // ACL.AceCount
        let mut grants = Vec::new();
        for i in 0..count as u32 {
            let mut ace: Ptr = std::ptr::null_mut();
            if GetAce(dacl, i, &mut ace) == 0 {
                return Err(io::Error::last_os_error());
            }
            let ace = ace.cast::<u8>();
            if matches!(ace.read(), ACCESS_ALLOWED | ACCESS_ALLOWED_CALLBACK) {
                grants.push((sid_bytes(ace.add(8).cast()), ace.add(4).cast::<u32>().read_unaligned()));
            }
        }
        Ok(Access { owner, grants: Some(grants) })
    }
}

fn access(key: &RegKey) -> io::Result<Access> {
    let mut sd = descriptor(key, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION)?;
    // SAFETY: just filled in by the registry.
    unsafe { parse(sd.as_mut_ptr().cast()) }
}

/// The entries of the key's access list as SDDL: `(A;...)(A;...)`.
fn grants_sddl(key: &RegKey) -> io::Result<String> {
    let mut sd = descriptor(key, DACL_SECURITY_INFORMATION)?;
    let mut text: *mut u16 = std::ptr::null_mut();
    let mut len = 0;
    // SAFETY: `sd` is valid; `text` receives `len` characters, freed below.
    let sddl = unsafe {
        if ConvertSecurityDescriptorToStringSecurityDescriptorW(
            sd.as_mut_ptr().cast(),
            1,
            DACL_SECURITY_INFORMATION,
            &mut text,
            &mut len,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(text, len as usize));
        LocalFree(text.cast());
        s
    };
    let sddl = sddl.trim_end_matches('\0');
    match sddl.find('(') {
        Some(at) => Ok(sddl[at..].to_string()),
        // Nothing to copy, and copying "no list" would open the key instead of closing it.
        None => Err(io::Error::other("the audio device's own key has no access list")),
    }
}

/// Open a key without following a link, however deep in the tree it is given.
fn open(parent: &RegKey, path: &str, access: u32) -> io::Result<RegKey> {
    parent.open_subkey_with_options_flags(path, REG_OPTION_OPEN_LINK, access)
}

fn is_link(key: &RegKey) -> bool {
    key.get_raw_value("SymbolicLinkValue").is_ok()
}

/// Open a key to change its values, refusing a link.
pub fn open_for_values(root: &RegKey, path: &str) -> io::Result<RegKey> {
    let key = open(root, path, winreg::enums::KEY_QUERY_VALUE | KEY_SET_VALUE)?;
    if is_link(&key) { Err(link_error()) } else { Ok(key) }
}

fn link_error() -> io::Error {
    io::Error::other("the key is a link to somewhere else; delete it with an administrator's registry editor")
}

/// Whether anyone can do more to the endpoint's effects key, or to anything in it, than Windows
/// allows. `endpoint_path` is the endpoint's own key. Needs no privileges.
pub fn fx_is_exposed(root: &RegKey, endpoint_path: &str) -> bool {
    fx_exposed(root, endpoint_path, &[])
}

fn fx_exposed(root: &RegKey, endpoint_path: &str, also_trust: &[Sid]) -> bool {
    // Unreadable or gone: nothing to compare with, and nothing that can be said.
    let Ok(endpoint) = root.open_subkey(endpoint_path).and_then(|k| access(&k)) else { return false };
    let fx = match open(root, &format!(r"{endpoint_path}\FxProperties"), KEY_READ) {
        Ok(fx) => fx,
        // The endpoint can be read and this can't: someone shut it.
        Err(e) => return e.kind() == io::ErrorKind::PermissionDenied,
    };
    if is_link(&fx) {
        return true;
    }
    let Ok(own) = access(&fx) else { return true };
    // As Windows made it. CAGEq always changed the owner along with the access list, and nobody
    // without administrator rights can hand it back to SYSTEM.
    if is_system(&own.owner) && own.grants.is_some() {
        return false;
    }
    exposes(&own, &endpoint, also_trust) || inside_exposed(&fx, &endpoint, also_trust, MAX_DEPTH)
}

fn inside_exposed(key: &RegKey, endpoint: &Access, also_trust: &[Sid], depth: u32) -> bool {
    depth > 0
        && key.enum_keys().flatten().any(|name| match open(key, &name, KEY_READ) {
            Ok(sub) => {
                is_link(&sub)
                    || access(&sub).map_or(true, |a| exposes(&a, endpoint, also_trust))
                    || inside_exposed(&sub, endpoint, also_trust, depth - 1)
            }
            Err(e) => e.kind() == io::ErrorKind::PermissionDenied,
        })
}

/// Give the endpoint's effects key, and everything in it that lets too many in, the access the
/// endpoint's own key has. Links inside are removed. Needs administrator rights.
pub fn repair_fx(root: &RegKey, endpoint_path: &str) -> io::Result<()> {
    enable_take_ownership()?;
    repair(root, endpoint_path, &[])
}

fn repair(root: &RegKey, endpoint_path: &str, also_trust: &[Sid]) -> io::Result<()> {
    let endpoint_key = root.open_subkey(endpoint_path)?;
    let endpoint = access(&endpoint_key)?;
    let sddl = format!("D:ARAI{}", grants_sddl(&endpoint_key)?);
    let fx_path = format!(r"{endpoint_path}\FxProperties");
    if open(root, &fx_path, KEY_READ).is_ok_and(|k| is_link(&k)) {
        return Err(link_error());
    }
    repair_key(root, &fx_path, &endpoint, &sddl, also_trust, MAX_DEPTH)
}

/// Closed from the top down, so nothing new can be put into a key once its turn has come.
fn repair_key(
    parent: &RegKey,
    path: &str,
    endpoint: &Access,
    sddl: &str,
    also_trust: &[Sid],
    depth: u32,
) -> io::Result<()> {
    let own = open(parent, path, READ_CONTROL).and_then(|k| access(&k));
    if own.as_ref().map_or(true, |a| exposes(a, endpoint, also_trust)) {
        if own.as_ref().map_or(true, |a| !trusted(&a.owner) && !also_trust.contains(&a.owner)) {
            set_security(&open(parent, path, WRITE_OWNER)?, OWNER_SECURITY_INFORMATION, "O:BA")?;
        }
        set_security(&open(parent, path, WRITE_DAC)?, DACL_SECURITY_INFORMATION, sddl)?;
    }
    if depth == 0 {
        return Ok(());
    }
    let key = open(parent, path, KEY_READ)?;
    let names: Vec<String> = key.enum_keys().flatten().collect();
    for name in names {
        if open(&key, &name, KEY_READ).is_ok_and(|k| is_link(&k)) {
            let link = open(&key, &name, DELETE)?;
            // SAFETY: a valid handle, which `link` still closes afterwards.
            let status = unsafe { NtDeleteKey(link.raw_handle().cast()) };
            if status < 0 {
                return Err(io::Error::other(format!("could not remove the link {name} (0x{status:08x})")));
            }
            continue;
        }
        repair_key(&key, &name, endpoint, sddl, also_trust, depth - 1)?;
    }
    Ok(())
}

/// Make Administrators the owner of a key and give them full control, on top of the access its
/// parent key has. For Windows versions where administrators can't write to the endpoint keys.
pub fn take_over(root: &RegKey, path: &str) -> io::Result<()> {
    enable_take_ownership()?;
    let (endpoint_path, _) = path.rsplit_once('\\').ok_or_else(|| io::Error::other("not a subkey"))?;
    let inherited = grants_sddl(&root.open_subkey(endpoint_path)?)?;
    set_security(&open(root, path, WRITE_OWNER)?, OWNER_SECURITY_INFORMATION, "O:BA")?;
    let sddl = format!("D:ARAI(A;CI;KA;;;BA){inherited}");
    set_security(&open(root, path, WRITE_DAC)?, DACL_SECURITY_INFORMATION, &sddl)
}

/// Set exactly this on this key: unlike `SetNamedSecurityInfo`, nothing is passed on to subkeys and
/// no path is looked up again.
fn set_security(key: &RegKey, info: u32, sddl: &str) -> io::Result<()> {
    let sd = crate::setup::security_descriptor(sddl).ok_or_else(io::Error::last_os_error)?;
    // SAFETY: a valid key handle and the descriptor just built, freed here.
    let rc = unsafe {
        let rc = RegSetKeySecurity(key.raw_handle().cast(), info, sd);
        LocalFree(sd);
        rc
    };
    check(rc)
}

/// Enable `SeTakeOwnershipPrivilege`: an administrator's token has it, but switched off, and
/// Windows won't switch it on by itself.
fn enable_take_ownership() -> io::Result<()> {
    const TOKEN_ADJUST_PRIVILEGES: u32 = 0x0020;
    const TOKEN_QUERY: u32 = 0x0008;
    const SE_PRIVILEGE_ENABLED: u32 = 0x0002;
    let name: Vec<u16> = "SeTakeOwnershipPrivilege\0".encode_utf16().collect();
    let mut token: Ptr = std::ptr::null_mut();
    let mut luid = Luid { low: 0, high: 0 };
    // SAFETY: `name` is NUL-terminated, the structs have the documented layout, and the token is
    // closed here. `AdjustTokenPrivileges` reports success even when it granted nothing; the
    // verdict is the last error.
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut result = Ok(());
        if LookupPrivilegeValueW(std::ptr::null(), name.as_ptr(), &mut luid) == 0 {
            result = Err(io::Error::last_os_error());
        } else {
            let privileges = TokenPrivileges { count: 1, luid, attributes: SE_PRIVILEGE_ENABLED };
            let ok = AdjustTokenPrivileges(token, 0, &privileges, 0, std::ptr::null_mut(), std::ptr::null_mut());
            let last = io::Error::last_os_error();
            if ok == 0 || last.raw_os_error().unwrap_or(0) != 0 {
                result = Err(last);
            }
        }
        CloseHandle(token);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use winreg::enums::{HKEY_CURRENT_USER, REG_LINK, REG_OPTION_VOLATILE};

    fn from_sddl(sddl: &str) -> Access {
        let sd = crate::setup::security_descriptor(sddl).expect("valid SDDL");
        // SAFETY: just built; freed after it is copied out.
        unsafe {
            let a = parse(sd).unwrap();
            LocalFree(sd);
            a
        }
    }

    /// What Windows 11 has on an endpoint key, shortened: users may set values there.
    const ENDPOINT: &str = "O:SYD:AI(A;ID;KA;;;SY)(A;CIID;CCDCSWRPRC;;;BA)(A;ID;CCSWRPWPRC;;;BU)(A;CIID;CCDC;;;BU)";

    #[test]
    fn only_access_beyond_the_endpoints_own_counts() {
        let endpoint = from_sddl(ENDPOINT);
        let exposed = |sddl: &str| exposes(&from_sddl(sddl), &endpoint, &[]);

        assert!(!exposed(ENDPOINT));
        // Taken over by an administrator (Equalizer APO's setup, or ours): fine.
        assert!(!exposed("O:BAD:(A;CI;KA;;;BA)(A;;KR;;;BU)"));
        // What old versions left: no access list.
        assert!(exposed("O:BA"));
        assert!(exposed("O:BAD:NO_ACCESS_CONTROL"));
        // What someone may have added since — for everyone, or one user — also dressed up as
        // inherited, or as a generic right.
        assert!(exposed("O:BAD:(A;;KA;;;WD)"));
        assert!(exposed("O:BAD:(A;;KA;;;S-1-5-21-1-2-3-1001)"));
        assert!(exposed("O:BAD:AI(A;ID;KA;;;BU)"));
        assert!(exposed("O:BAD:(A;;GA;;;BU)"));
        assert!(exposed("O:BAD:(A;;WD;;;BU)"));
        // Owning it is enough to change the rest.
        assert!(exposed("O:S-1-5-21-1-2-3-1001D:(A;;KR;;;BU)"));
        // Reading isn't changing.
        assert!(!exposed("O:BAD:(A;;KR;;;WD)"));
    }

    /// A throwaway key of the current user, gone again when dropped.
    struct TestKey {
        hkcu: RegKey,
        path: String,
    }
    impl TestKey {
        fn new(name: &str) -> TestKey {
            let hkcu = RegKey::predef(HKEY_CURRENT_USER);
            let path = format!(r"Software\CAGEqSetupTest-{name}-{}", std::process::id());
            // Volatile, so even a crashed test leaves nothing past the next sign-out.
            for sub in ["", r"\FxProperties", r"\FxProperties\{a}", r"\FxProperties\{a}\User"] {
                hkcu.create_subkey_with_options_flags(format!("{path}{sub}"), REG_OPTION_VOLATILE, KEY_READ | KEY_SET_VALUE)
                    .unwrap();
            }
            TestKey { hkcu, path }
        }
        fn me(&self) -> Vec<Sid> {
            vec![access(&self.hkcu.open_subkey(&self.path).unwrap()).unwrap().owner]
        }
        fn set(&self, sub: &str, sddl: &str) {
            let key = open(&self.hkcu, &format!("{}{sub}", self.path), WRITE_DAC).unwrap();
            set_security(&key, DACL_SECURITY_INFORMATION, sddl).unwrap();
        }
        fn exposed(&self) -> bool {
            fx_exposed(&self.hkcu, &self.path, &self.me())
        }
        fn repair(&self) -> io::Result<()> {
            repair(&self.hkcu, &self.path, &self.me())
        }
    }
    impl Drop for TestKey {
        fn drop(&mut self) {
            let _ = self.hkcu.delete_subkey_all(&self.path);
        }
    }

    #[test]
    fn a_repair_closes_the_key_and_everything_in_it() {
        let t = TestKey::new("repair");
        assert!(!t.exposed(), "as created");
        for sub in [r"\FxProperties", r"\FxProperties\{a}", r"\FxProperties\{a}\User"] {
            for opened in ["D:NO_ACCESS_CONTROL", "D:P(A;;KA;;;WD)", "D:AI(A;ID;KA;;;WD)"] {
                t.set(sub, opened);
                assert!(t.exposed(), "{sub} {opened}");
                t.repair().unwrap();
                assert!(!t.exposed(), "{sub} {opened} after the repair");
            }
        }
        // Closed to the same access as the endpoint's key, not to everyone.
        let sddl = |sub: &str| grants_sddl(&t.hkcu.open_subkey(format!("{}{sub}", t.path)).unwrap()).unwrap();
        assert_eq!(sddl(r"\FxProperties"), sddl(""));
        open_for_values(&t.hkcu, &format!(r"{}\FxProperties", t.path)).unwrap().set_value("x", &1u32).unwrap();
    }

    /// A link planted while the key was open is removed; what it points at is left alone.
    #[test]
    fn a_link_is_removed_not_followed() {
        const REG_OPTION_CREATE_LINK: u32 = 0x0002;
        let t = TestKey::new("link");
        let target = TestKey::new("target");
        let before = "D:P(A;;KA;;;WD)";
        target.set("", before);
        // A link's target is given in the kernel's own terms: \REGISTRY\USER\<SID>\...
        let sid = t.me().remove(0);
        let subs: Vec<String> = sid[8..].chunks(4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]).to_string()).collect();
        let to = format!(r"\REGISTRY\USER\S-1-5-{}\{}", subs.join("-"), target.path);
        let (link, _) = t
            .hkcu
            .create_subkey_with_options_flags(
                format!(r"{}\FxProperties\link", t.path),
                REG_OPTION_CREATE_LINK | REG_OPTION_VOLATILE,
                KEY_SET_VALUE | KEY_CREATE_LINK,
            )
            .unwrap();
        let bytes = to.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<u8>>();
        link.set_raw_value("SymbolicLinkValue", &winreg::RegValue { bytes, vtype: REG_LINK }).unwrap();
        drop(link);

        assert!(t.exposed());
        t.repair().unwrap();
        assert!(!t.exposed());
        assert!(open(&t.hkcu, &format!(r"{}\FxProperties\link", t.path), KEY_READ).is_err(), "the link is gone");
        assert_eq!(grants_sddl(&t.hkcu.open_subkey(&target.path).unwrap()).unwrap(), "(A;;KA;;;WD)", "its target is untouched");
    }
}
