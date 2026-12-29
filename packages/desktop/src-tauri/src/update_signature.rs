//! The signatures on a desktop release's `manifest.json`.
//!
//! ⚠ THE DOWNLOAD SERVER IS NOT TRUSTED. `manifest.json` names each installer and its SHA-256, and it
//! comes from the same R2 bucket as the installers, written by the same upload token. A hash from
//! there only proves the file is the one the bucket meant; whoever can write to the bucket can swap
//! both. So the manifest is signed in the release workflow by a job that has the signing keys and no
//! R2 token, and this binary carries the public keys it accepts. A manifest missing either signature,
//! or with one no listed key made, is refused: no installer is downloaded from it.
//!
//! It is signed twice, and both must verify (docs/adr/003-post-quantum-update-signing.md):
//!
//! - Ed25519 over [`SIGNED_MESSAGE_PREFIX`] followed by the manifest's exact bytes, beside it as
//!   `manifest.json.sig`: 128 hex characters. Installs from before the second signature read only this.
//! - SLH-DSA-SHA2-128s (FIPS 205, empty context) over [`SLH_DSA_SIGNED_MESSAGE_PREFIX`] followed by
//!   the manifest's exact bytes, beside it as `manifest.json.slh-dsa.sig`: 15,712 hex characters. Its
//!   security rests on SHA-256 alone, so it still holds if Ed25519 falls, to a quantum computer or
//!   otherwise. Requiring both means forging an update takes breaking both, and stripping the second
//!   signature gets a manifest refused, not accepted on the first alone.
//!
//! Production and dev releases have keys of their own (each a secret on its GitHub Environment), so a
//! dev key cannot sign a production update.
//!
//! Rotating a key: add the new public key here, release, and only then sign with the new key. Every
//! install that took the release with both keys accepts either. Remove the old key a release later.
//! `.github/scripts/sign-desktop-manifest.mjs` refuses to sign with a key this file does not list for
//! that environment, so a release cannot ship a manifest its own binaries would refuse.

use ring::signature::{UnparsedPublicKey, ED25519};
use slh_dsa::{Sha2_128s, Signature as SlhDsaSignature, VerifyingKey as SlhDsaVerifyingKey};

/// Prefixed to the manifest before signing, so a signature made for anything else is never one here.
pub(crate) const SIGNED_MESSAGE_PREFIX: &[u8] = b"companion-hub desktop update manifest v1\n";

/// Prefixed to the manifest before the SLH-DSA signature. It names the algorithm, so neither
/// signature is ever the other.
pub(crate) const SLH_DSA_SIGNED_MESSAGE_PREFIX: &[u8] =
    b"companion-hub desktop update manifest slh-dsa-sha2-128s v1\n";

/// An SLH-DSA-SHA2-128s signature's length in bytes (FIPS 205, table 2).
const SLH_DSA_SIGNATURE_BYTES: usize = 7856;

/// Ed25519 public keys (32 bytes, hex) that sign production releases (`dl.ci.computer`).
pub(crate) const PRODUCTION_UPDATE_KEYS: &[&str] =
    &["b5a7554340560b4efc30dfcc0135d93d029bec3c1f12e360537ee711c771ed50"];

/// Ed25519 public keys (32 bytes, hex) that sign dev releases (`dl-dev.ci.computer`).
pub(crate) const DEV_UPDATE_KEYS: &[&str] =
    &["1834daee641c654d834e1433089222e1f4d8a21093a3be8a865d650007c737e2"];

/// SLH-DSA-SHA2-128s public keys (32 bytes, hex) that sign production releases (`dl.ci.computer`).
pub(crate) const PRODUCTION_UPDATE_KEYS_SLH_DSA: &[&str] =
    &["d8dd3479eb3ae8fcaa973a6c0bd2b85156efb8bca4e19bfd0245d73089a73b31"];

/// SLH-DSA-SHA2-128s public keys (32 bytes, hex) that sign dev releases (`dl-dev.ci.computer`).
pub(crate) const DEV_UPDATE_KEYS_SLH_DSA: &[&str] =
    &["4848cf8f788ddc1dd326188ca5d8b0576a31f0517d907bdc8e44199a904fd7a7"];

/// Debug builds only: keys to accept as well, for a local update server (`CI_HUB_UPDATE_BASE_URL`).
#[cfg(debug_assertions)]
const UPDATE_PUBLIC_KEY_ENV: &str = "CI_HUB_UPDATE_PUBLIC_KEY";
#[cfg(debug_assertions)]
const UPDATE_PUBLIC_KEY_SLH_DSA_ENV: &str = "CI_HUB_UPDATE_PUBLIC_KEY_SLH_DSA";

/// The public keys a build accepts, one list per signature. Each signature may come from any key on
/// its list, as during a rotation.
#[derive(Debug, Clone, Default)]
pub(crate) struct UpdateKeys {
    pub(crate) ed25519: Vec<[u8; 32]>,
    pub(crate) slh_dsa: Vec<[u8; 32]>,
}

/// The keys this binary accepts: production's in a production build, dev's otherwise.
pub(crate) fn trusted_update_keys() -> UpdateKeys {
    update_keys(matches!(
        option_env!("CI_HUB_ENVIRONMENT").map(str::trim),
        Some("production")
    ))
}

/// The keys of production releases, whatever this build is: only those publish a Hub image under a
/// version or as `latest`.
pub(crate) fn production_update_keys() -> UpdateKeys {
    update_keys(true)
}

fn update_keys(production: bool) -> UpdateKeys {
    let (ed25519, slh_dsa) = if production {
        (PRODUCTION_UPDATE_KEYS, PRODUCTION_UPDATE_KEYS_SLH_DSA)
    } else {
        (DEV_UPDATE_KEYS, DEV_UPDATE_KEYS_SLH_DSA)
    };
    let decode = |list: &[&str]| -> Vec<[u8; 32]> {
        list.iter().filter_map(|key| decode_key(key)).collect()
    };
    #[allow(unused_mut)]
    let mut keys = UpdateKeys {
        ed25519: decode(ed25519),
        slh_dsa: decode(slh_dsa),
    };
    #[cfg(test)]
    {
        keys.ed25519.push(test_key::public());
        keys.slh_dsa.push(test_key::slh_dsa_public());
    }
    #[cfg(debug_assertions)]
    for (variable, list) in [
        (UPDATE_PUBLIC_KEY_ENV, &mut keys.ed25519),
        (UPDATE_PUBLIC_KEY_SLH_DSA_ENV, &mut keys.slh_dsa),
    ] {
        if let Some(key) = std::env::var(variable)
            .ok()
            .and_then(|key| decode_key(&key))
        {
            list.push(key);
        }
    }
    keys
}

/// Whether `manifest` carries both signatures, each made by a key on its list. `ed25519_file` is the
/// text of `manifest.json.sig` and `slh_dsa_file` that of `manifest.json.slh-dsa.sig`.
pub(crate) fn verify_manifest_signatures(
    manifest: &[u8],
    ed25519_file: &str,
    slh_dsa_file: &str,
    keys: &UpdateKeys,
) -> Result<(), String> {
    if keys.ed25519.is_empty() || keys.slh_dsa.is_empty() {
        return Err(
            "This build has no update signing key, so it installs no update. Download the new version from ci.computer."
                .to_string(),
        );
    }
    verify_ed25519(manifest, ed25519_file, &keys.ed25519)?;
    verify_slh_dsa(manifest, slh_dsa_file, &keys.slh_dsa)
}

/// Whether one of `keys` made the Ed25519 signature in `signature_file`.
fn verify_ed25519(manifest: &[u8], signature_file: &str, keys: &[[u8; 32]]) -> Result<(), String> {
    let signature = decode_hex(signature_file.trim())
        .filter(|bytes| bytes.len() == 64)
        .ok_or_else(|| {
            "The release manifest's signature is malformed — refusing to update".to_string()
        })?;
    let mut message = Vec::with_capacity(SIGNED_MESSAGE_PREFIX.len() + manifest.len());
    message.extend_from_slice(SIGNED_MESSAGE_PREFIX);
    message.extend_from_slice(manifest);
    if keys.iter().any(|key| {
        UnparsedPublicKey::new(&ED25519, key)
            .verify(&message, &signature)
            .is_ok()
    }) {
        return Ok(());
    }
    Err(not_signed())
}

/// Whether one of `keys` made the SLH-DSA-SHA2-128s signature in `signature_file`.
fn verify_slh_dsa(manifest: &[u8], signature_file: &str, keys: &[[u8; 32]]) -> Result<(), String> {
    let signature = decode_hex(signature_file.trim())
        .filter(|bytes| bytes.len() == SLH_DSA_SIGNATURE_BYTES)
        .and_then(|bytes| SlhDsaSignature::<Sha2_128s>::try_from(bytes.as_slice()).ok())
        .ok_or_else(|| {
            "The release manifest's post-quantum signature is malformed — refusing to update"
                .to_string()
        })?;
    let mut message = Vec::with_capacity(SLH_DSA_SIGNED_MESSAGE_PREFIX.len() + manifest.len());
    message.extend_from_slice(SLH_DSA_SIGNED_MESSAGE_PREFIX);
    message.extend_from_slice(manifest);
    if keys.iter().any(|key| {
        SlhDsaVerifyingKey::<Sha2_128s>::try_from(key.as_slice()).is_ok_and(|key| {
            key.try_verify_with_context(&message, &[], &signature)
                .is_ok()
        })
    }) {
        return Ok(());
    }
    Err(not_signed())
}

fn not_signed() -> String {
    "The release manifest is not signed by Companion Intelligence — refusing to update".to_string()
}

/// A fixed key that test builds alone accept, for the updater's local test servers to sign with.
#[cfg(test)]
pub(crate) mod test_key {
    use ring::signature::{Ed25519KeyPair, KeyPair};

    fn pair() -> Ed25519KeyPair {
        Ed25519KeyPair::from_seed_unchecked(&[7u8; 32]).expect("test seed")
    }

    pub(crate) fn public() -> [u8; 32] {
        pair().public_key().as_ref().try_into().expect("32 bytes")
    }

    /// `manifest.json.sig` for `manifest`.
    pub(crate) fn sign(manifest: &[u8]) -> String {
        let mut message = super::SIGNED_MESSAGE_PREFIX.to_vec();
        message.extend_from_slice(manifest);
        hex(pair().sign(&message).as_ref())
    }

    /// The SLH-DSA test key: the same one `scripts/__tests__/desktop-update-manifest.test.ts` signs
    /// the shared test vector with.
    fn slh_dsa_pair() -> slh_dsa::SigningKey<slh_dsa::Sha2_128s> {
        slh_dsa::SigningKey::slh_keygen_internal(&[7u8; 16], &[8u8; 16], &[9u8; 16])
    }

    pub(crate) fn slh_dsa_public() -> [u8; 32] {
        use slh_dsa::signature::Keypair;
        slh_dsa_pair()
            .verifying_key()
            .to_bytes()
            .as_slice()
            .try_into()
            .expect("32 bytes")
    }

    /// `manifest.json.slh-dsa.sig` for `manifest`. Slow in a test build (seconds), so sign each
    /// manifest once.
    pub(crate) fn sign_slh_dsa(manifest: &[u8]) -> String {
        let mut message = super::SLH_DSA_SIGNED_MESSAGE_PREFIX.to_vec();
        message.extend_from_slice(manifest);
        sign_raw_slh_dsa(&message)
    }

    /// An SLH-DSA signature over `message` exactly as given, with no prefix added.
    pub(crate) fn sign_raw_slh_dsa(message: &[u8]) -> String {
        let signature = slh_dsa_pair()
            .try_sign_with_context(message, &[], None)
            .expect("sign");
        hex(&signature.to_bytes())
    }

    /// Both signature files for `manifest`, as a release publishes them.
    pub(crate) fn sign_both(manifest: &[u8]) -> (String, String) {
        (sign(manifest), sign_slh_dsa(manifest))
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }
}

fn decode_key(hex: &str) -> Option<[u8; 32]> {
    decode_hex(hex.trim())?.try_into().ok()
}

fn decode_hex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    let digit = |byte: u8| match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    };
    text.as_bytes()
        .chunks(2)
        .map(|pair| Some(digit(pair[0])? << 4 | digit(pair[1])?))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    fn key_pair() -> Ed25519KeyPair {
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).expect("generate");
        Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("parse")
    }

    fn public(pair: &Ed25519KeyPair) -> [u8; 32] {
        pair.public_key().as_ref().try_into().expect("32 bytes")
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn sign(pair: &Ed25519KeyPair, manifest: &[u8]) -> String {
        let mut message = SIGNED_MESSAGE_PREFIX.to_vec();
        message.extend_from_slice(manifest);
        format!("{}\n", hex(pair.sign(&message).as_ref()))
    }

    const MANIFEST: &[u8] = br#"{"version":"0.3.14","platforms":{}}"#;

    /// The test vector: `MANIFEST`'s SLH-DSA signature by [`test_key`], made by
    /// `sign-desktop-manifest.mjs` (`scripts/__tests__/desktop-update-manifest.test.ts` checks it
    /// there). A real one, and SLH-DSA signing takes seconds in a test build, so most tests here use it.
    const SLH_DSA_VECTOR: &str = include_str!("../testdata/update-manifest-vector.slh-dsa.sig");

    /// The test keys, as a test build trusts them.
    fn test_keys() -> UpdateKeys {
        UpdateKeys {
            ed25519: vec![test_key::public()],
            slh_dsa: vec![test_key::slh_dsa_public()],
        }
    }

    #[test]
    fn accepts_a_manifest_both_listed_keys_signed() {
        let ed25519 = test_key::sign(MANIFEST);
        assert!(
            verify_manifest_signatures(MANIFEST, &ed25519, SLH_DSA_VECTOR, &test_keys()).is_ok()
        );
        // Any listed key will do for each, as during a rotation.
        let mut keys = test_keys();
        keys.ed25519.insert(0, public(&key_pair()));
        keys.slh_dsa.insert(0, [3u8; 32]);
        assert!(verify_manifest_signatures(MANIFEST, &ed25519, SLH_DSA_VECTOR, &keys).is_ok());
        assert!(verify_manifest_signatures(
            MANIFEST,
            &ed25519.to_uppercase(),
            &SLH_DSA_VECTOR.to_uppercase(),
            &test_keys()
        )
        .is_ok());
    }

    /// Stripping the post-quantum signature must not leave a manifest Ed25519 alone gets accepted,
    /// nor the other way round.
    #[test]
    fn refuses_either_signature_alone_or_the_two_swapped() {
        let ed25519 = test_key::sign(MANIFEST);
        let keys = test_keys();
        for (case, ed, slh) in [
            ("Ed25519 alone", ed25519.as_str(), ""),
            ("SLH-DSA alone", "", SLH_DSA_VECTOR),
            ("swapped", SLH_DSA_VECTOR, ed25519.as_str()),
            (
                "a 404 page for the second",
                ed25519.as_str(),
                "<html>404</html>",
            ),
        ] {
            assert!(
                verify_manifest_signatures(MANIFEST, ed, slh, &keys).is_err(),
                "{case}"
            );
        }
    }

    #[test]
    fn refuses_an_slh_dsa_signature_by_another_key_or_over_another_manifest() {
        let changed = br#"{"version":"0.3.15","platforms":{}}"#;
        let keys = test_keys();
        assert!(verify_manifest_signatures(
            changed,
            &test_key::sign(changed),
            SLH_DSA_VECTOR,
            &keys
        )
        .is_err());
        let other = UpdateKeys {
            slh_dsa: vec![[3u8; 32]],
            ..test_keys()
        };
        assert!(verify_manifest_signatures(
            MANIFEST,
            &test_key::sign(MANIFEST),
            SLH_DSA_VECTOR,
            &other
        )
        .is_err());
    }

    #[test]
    fn refuses_a_malformed_or_truncated_slh_dsa_signature() {
        let ed25519 = test_key::sign(MANIFEST);
        let vector = SLH_DSA_VECTOR.trim();
        let mut flipped = vector.to_string();
        flipped.replace_range(
            100..102,
            if &vector[100..102] == "00" {
                "01"
            } else {
                "00"
            },
        );
        for (case, bad) in [
            ("truncated", vector[..vector.len() - 2].to_string()),
            ("too long", format!("{vector}00")),
            ("not hex", format!("zz{}", &vector[2..])),
            ("one byte changed", flipped),
        ] {
            assert!(
                verify_manifest_signatures(MANIFEST, &ed25519, &bad, &test_keys()).is_err(),
                "{case}"
            );
        }
    }

    /// A signature over the manifest without its prefix, or with the Ed25519 one, is not one.
    #[test]
    fn refuses_an_slh_dsa_signature_without_its_own_prefix() {
        let mut ed25519_prefixed = SIGNED_MESSAGE_PREFIX.to_vec();
        ed25519_prefixed.extend_from_slice(MANIFEST);
        let ed25519 = test_key::sign(MANIFEST);
        for (case, message) in [
            ("bare", MANIFEST.to_vec()),
            ("Ed25519's prefix", ed25519_prefixed),
        ] {
            let signature = test_key::sign_raw_slh_dsa(&message);
            assert!(
                verify_manifest_signatures(MANIFEST, &ed25519, &signature, &test_keys()).is_err(),
                "{case}"
            );
        }
    }

    #[test]
    fn refuses_an_ed25519_signature_by_another_key_over_another_manifest_or_bare() {
        let pair = key_pair();
        let keys = UpdateKeys {
            ed25519: vec![public(&pair)],
            ..test_keys()
        };
        let check = |signature: &str| {
            verify_manifest_signatures(MANIFEST, signature, SLH_DSA_VECTOR, &keys)
        };
        assert!(check(&sign(&pair, MANIFEST)).is_ok());
        assert!(check(&sign(&key_pair(), MANIFEST)).is_err());
        assert!(check(&sign(&pair, br#"{"version":"0.3.15","platforms":{}}"#)).is_err());
        // A signature over the manifest alone, without the prefix, is not one.
        assert!(check(&hex(pair.sign(MANIFEST).as_ref())).is_err());
        for bad in [
            "",
            "zz",
            &"ab".repeat(63),
            &"ab".repeat(65),
            "<html>404</html>",
        ] {
            assert!(check(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn a_build_missing_either_key_list_installs_nothing() {
        let ed25519 = test_key::sign(MANIFEST);
        for keys in [
            UpdateKeys {
                ed25519: vec![],
                ..test_keys()
            },
            UpdateKeys {
                slh_dsa: vec![],
                ..test_keys()
            },
        ] {
            let error =
                verify_manifest_signatures(MANIFEST, &ed25519, SLH_DSA_VECTOR, &keys).unwrap_err();
            assert!(error.contains("no update signing key"), "{error}");
        }
    }

    /// The same keys, manifest and signatures as `scripts/__tests__/desktop-update-manifest.test.ts`,
    /// where `sign-desktop-manifest.mjs` makes them: the release signs exactly what this checks.
    #[test]
    fn matches_the_release_workflow_signer() {
        const PUBLIC: &str = "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c";
        const SIGNATURE: &str = "14247a3a3e967fd14ed154b28a750a59f48f2aa80332a87b17c3751298b220e05038e6c87e358473d94017bc28b088dda8bb1cfc5dc8147af1ca5bc7cf31e60c";
        const SLH_DSA_PUBLIC: &str =
            "0909090909090909090909090909090944edf54d899bbbe92b1f041eb358f860";
        assert_eq!(hex(&test_key::public()), PUBLIC);
        assert_eq!(test_key::sign(MANIFEST), SIGNATURE);
        assert_eq!(hex(&test_key::slh_dsa_public()), SLH_DSA_PUBLIC);
        let keys = UpdateKeys {
            ed25519: vec![decode_key(PUBLIC).expect("key")],
            slh_dsa: vec![decode_key(SLH_DSA_PUBLIC).expect("key")],
        };
        assert!(verify_manifest_signatures(
            MANIFEST,
            &format!("{SIGNATURE}\n"),
            SLH_DSA_VECTOR,
            &keys
        )
        .is_ok());
    }

    #[test]
    fn every_listed_key_is_a_32_byte_hex_key() {
        for key in PRODUCTION_UPDATE_KEYS
            .iter()
            .chain(DEV_UPDATE_KEYS)
            .chain(PRODUCTION_UPDATE_KEYS_SLH_DSA)
            .chain(DEV_UPDATE_KEYS_SLH_DSA)
        {
            assert!(decode_key(key).is_some(), "{key}");
        }
        for key in PRODUCTION_UPDATE_KEYS_SLH_DSA
            .iter()
            .chain(DEV_UPDATE_KEYS_SLH_DSA)
        {
            let bytes = decode_key(key).expect("key");
            assert!(
                SlhDsaVerifyingKey::<Sha2_128s>::try_from(bytes.as_slice()).is_ok(),
                "{key}"
            );
        }
    }
}
