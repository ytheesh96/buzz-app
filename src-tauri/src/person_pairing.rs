//! "Send to a person": the owner of a machine's private link (its buzz-host
//! iroh gateway) pairs a community member's device without a link or QR code.
//!
//! The owner's app asks buzz-host for an offer bound to the member's Nostr
//! pubkey (`gateway.pair.start` with `person`), seals it to that member with
//! NIP-44 v2 (`person_pair_seal`) and posts only the ciphertext in their DM:
//! Buzz DMs are relay-hosted channels, readable by the relay, so the secret
//! never goes there in plaintext. The member's app opens it
//! (`person_pair_open`, which returns only a well-formed offer addressed to
//! this identity, never other plaintext), asks first, and on Allow pairs over
//! `buzz-gateway/pair/1` without digits: the reveal carries a BIP-340
//! signature by the member's key over `person_challenge` (offer id, both node
//! ids, both nonces). buzz-host checks it against the offer's pubkey and
//! confirms (buzz-host server/gateway-pairing.mjs; same known vector).

use iroh::EndpointId;
use nostr::{
    key::{PublicKey as NostrPublicKey, SecretKey as NostrSecretKey},
    nips::nip44,
};
use secp256k1::{schnorr, Keypair, SecretKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::identity::IdentityHost;

/// The `t` of a sealed person offer.
pub(crate) const PERSON_OFFER_TYPE: &str = "buzz-person-pair/1";
const PERSON_LABEL: &[u8] = b"buzz-gateway/pair/1 person\0";
/// Largest sealed offer accepted (an offer is well under 4 KiB).
const MAX_SEALED: usize = 16 * 1024;
const MAX_COMMUNITY: usize = 512;
const MAX_ENDPOINT_ADDR: usize = 3072;
const INVALID: &str = "This connection offer isn't valid.";

/// What a person offer's device signs: SHA-256 of the label, the offer id
/// (16 ASCII hex characters), both node ids and both nonces.
pub(crate) fn person_challenge(
    offer: &str,
    gateway: &EndpointId,
    device: &EndpointId,
    gateway_nonce: &[u8; 32],
    device_nonce: &[u8; 32],
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(PERSON_LABEL);
    hasher.update(offer.as_bytes());
    hasher.update(gateway.as_bytes());
    hasher.update(device.as_bytes());
    hasher.update(gateway_nonce);
    hasher.update(device_nonce);
    hasher.finalize().into()
}

/// The person's BIP-340 signature over `challenge`, in hex.
pub(crate) fn sign_person_challenge(
    key: &[u8; 32],
    challenge: &[u8; 32],
) -> Result<String, String> {
    let mut secret =
        SecretKey::from_secret_bytes(*key).map_err(|_| "Set up your identity first")?;
    let mut pair = Keypair::from_secret_key(&secret);
    secret.non_secure_erase();
    let mut random = Zeroizing::new([0u8; 32]);
    if getrandom::fill(random.as_mut()).is_err() {
        pair.non_secure_erase();
        return Err("refused".into());
    }
    let signature = schnorr::sign_with_aux_rand(challenge, &pair, &random);
    pair.non_secure_erase();
    Ok(signature.to_string())
}

/// Whether `sig` (hex) is `pubkey`'s (hex x-only) signature over `challenge`.
#[cfg(test)]
pub(crate) fn verify_person_sig(sig: &str, pubkey: &str, challenge: &[u8; 32]) -> bool {
    let (Ok(sig), Ok(key)) = (
        sig.parse::<schnorr::Signature>(),
        pubkey.parse::<secp256k1::XOnlyPublicKey>(),
    ) else {
        return false;
    };
    schnorr::verify(&sig, challenge, &key).is_ok()
}

fn hex64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// A person offer as sealed: everything the member's device needs to pair,
/// addressed to one pubkey.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PersonOffer {
    pub t: String,
    /// The community (relay URL) whose route this pairing saves.
    pub community: String,
    /// The offer id (16 hex characters, from the secret).
    pub offer: String,
    /// base64url, 32 bytes.
    pub secret: String,
    /// The gateway's route (base64url `EndpointAddr`).
    pub endpoint_addr: String,
    /// Unix seconds.
    pub expires_at: u64,
    /// The member's pubkey (hex): only they may open and use it.
    pub recipient: String,
}

impl PersonOffer {
    fn validate(&self) -> Result<(), String> {
        let secret = crate::iroh_tunnel::pair_secret(&self.secret).map_err(|_| INVALID)?;
        let community_ok = self.community.len() <= MAX_COMMUNITY
            && url::Url::parse(&self.community).ok().is_some_and(|u| {
                matches!(u.scheme(), "https" | "wss" | "http" | "ws") && u.host_str().is_some()
            });
        let addr_ok = !self.endpoint_addr.is_empty()
            && self.endpoint_addr.len() <= MAX_ENDPOINT_ADDR
            && self
                .endpoint_addr
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        if self.t != PERSON_OFFER_TYPE
            || self.secret.len() != 43
            || self.offer != crate::iroh_tunnel::pair_offer_id(&secret)
            || !community_ok
            || !addr_ok
            || self.expires_at == 0
            || !hex64(&self.recipient)
        {
            return Err(INVALID.into());
        }
        Ok(())
    }
}

/// NIP-44 v2 ciphertext of `offer` from `key` to its recipient.
pub(crate) fn seal(key: &[u8; 32], offer: &PersonOffer) -> Result<String, String> {
    offer.validate()?;
    let secret = NostrSecretKey::from_slice(key).map_err(|_| "Set up your identity first")?;
    let recipient = NostrPublicKey::from_hex(&offer.recipient).map_err(|_| INVALID)?;
    let plain = Zeroizing::new(serde_json::to_string(offer).map_err(|_| INVALID)?);
    nip44::encrypt(&secret, &recipient, plain.as_str(), nip44::Version::V2)
        .map_err(|_| INVALID.into())
}

/// The person offer `sender` sealed to `key`'s owner (`viewer`), or an error
/// for anything else: other plaintext never leaves here.
pub(crate) fn open(
    key: &[u8; 32],
    viewer: &str,
    sender: &str,
    sealed: &str,
) -> Result<PersonOffer, String> {
    if sealed.len() > MAX_SEALED || !hex64(sender) {
        return Err(INVALID.into());
    }
    let secret = NostrSecretKey::from_slice(key).map_err(|_| "Set up your identity first")?;
    let peer = NostrPublicKey::from_hex(sender).map_err(|_| INVALID)?;
    let plain = Zeroizing::new(nip44::decrypt(&secret, &peer, sealed).map_err(|_| INVALID)?);
    let offer: PersonOffer = serde_json::from_str(plain.as_str()).map_err(|_| INVALID)?;
    offer.validate()?;
    if offer.recipient != viewer {
        return Err(INVALID.into());
    }
    Ok(offer)
}

/// Seals a person offer (from `gateway.pair.start`) to `recipient` with this
/// identity's key. Only a well-formed offer for that recipient is sealed.
#[tauri::command]
pub(crate) async fn person_pair_seal(
    host: tauri::State<'_, IdentityHost>,
    recipient: String,
    offer: PersonOffer,
) -> Result<String, String> {
    if offer.recipient != recipient {
        return Err(INVALID.into());
    }
    host.with_key(move |key, _viewer| seal(key, &offer)).await
}

/// Opens a sealed person offer `sender` posted in a DM to this identity.
/// Returns only a well-formed person offer addressed to this identity; the
/// caller still checks that `sender` runs the community.
#[tauri::command]
pub(crate) async fn person_pair_open(
    host: tauri::State<'_, IdentityHost>,
    sender: String,
    sealed: String,
) -> Result<PersonOffer, String> {
    host.with_key(move |key, viewer| open(key, viewer, &sender, &sealed))
        .await
}

/// The largest member list an invited device sends (the gateway takes a
/// reveal of up to 256 KiB).
pub(crate) const MAX_MEMBERSHIP_BYTES: usize = 200 * 1024;
const MEMBERSHIP_KIND: u64 = 13534;

/// What an invited device adds to its reveal (an invite offer, minted with a
/// community invite): the key that joined, the relay-signed member list it
/// read after joining, and the name it goes by. buzz-host checks the list.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct InviteProof {
    pub member: serde_json::Value,
    pub name: Option<String>,
}

impl InviteProof {
    /// `membership` is the member list event as JSON (kind 13534).
    pub(crate) fn parse(membership: &str, name: Option<String>) -> Result<Self, String> {
        if membership.len() > MAX_MEMBERSHIP_BYTES {
            return Err("The community's member list is too large to send".into());
        }
        let member: serde_json::Value =
            serde_json::from_str(membership).map_err(|_| "Not a member list".to_owned())?;
        if member.get("kind").and_then(serde_json::Value::as_u64) != Some(MEMBERSHIP_KIND) {
            return Err("Not a member list".into());
        }
        let name = name
            .map(|n| {
                n.chars()
                    .filter(|c| !c.is_control())
                    .take(48)
                    .collect::<String>()
            })
            .map(|n| n.trim().to_owned())
            .filter(|n| !n.is_empty());
        Ok(Self { member, name })
    }
}

/// The fields a person's or invited device's reveal carries: its signature,
/// and for an invite also `signer`, `member` and `name`.
pub(crate) fn reveal_fields(
    sig: String,
    viewer: &str,
    invite: Option<&InviteProof>,
) -> serde_json::Map<String, serde_json::Value> {
    let mut fields = serde_json::Map::new();
    fields.insert("sig".into(), sig.into());
    if let Some(invite) = invite {
        fields.insert("signer".into(), viewer.into());
        fields.insert("member".into(), invite.member.clone());
        if let Some(name) = &invite.name {
            fields.insert("name".into(), name.clone().into());
        }
    }
    fields
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    use iroh::SecretKey as IrohKey;

    /// The person every pairing test signs as: secret key and x-only pubkey.
    pub(crate) fn test_person() -> ([u8; 32], String) {
        let key = [3u8; 32];
        let secret = SecretKey::from_secret_bytes(key).unwrap();
        let pubkey = Keypair::from_secret_key(&secret).x_only_public_key().0;
        (key, pubkey.to_string())
    }

    /// The same vector is checked by buzz-host (server/gateway-pairing.test.mjs).
    #[test]
    fn person_challenge_known_vector() {
        let gateway = IrohKey::from_bytes(&[1u8; 32]).public();
        let device = IrohKey::from_bytes(&[2u8; 32]).public();
        let challenge = person_challenge(
            "38de6d2888e4df6b",
            &gateway,
            &device,
            &[4u8; 32],
            &[5u8; 32],
        );
        assert_eq!(
            challenge
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>(),
            "d05e785f16b81485a9c709a4e834b198a11507384d2c2a16bd82293384ffa569"
        );
        assert_eq!(
            test_person().1,
            "531fe6068134503d2723133227c867ac8fa6c83c537e9a44c3c5bdbdcb1fe337"
        );
    }

    #[test]
    fn signatures_bind_key_offer_and_session() {
        let (key, pubkey) = test_person();
        let gateway = IrohKey::from_bytes(&[1u8; 32]).public();
        let device = IrohKey::from_bytes(&[2u8; 32]).public();
        let challenge = person_challenge(
            "38de6d2888e4df6b",
            &gateway,
            &device,
            &[4u8; 32],
            &[5u8; 32],
        );
        let sig = sign_person_challenge(&key, &challenge).unwrap();
        assert!(verify_person_sig(&sig, &pubkey, &challenge));
        // Wrong key.
        let other = sign_person_challenge(&[8u8; 32], &challenge).unwrap();
        assert!(!verify_person_sig(&other, &pubkey, &challenge));
        // Wrong offer, or replayed into a session with another gateway nonce.
        let wrong_offer = person_challenge(
            "0123456789abcdef",
            &gateway,
            &device,
            &[4u8; 32],
            &[5u8; 32],
        );
        let replay = person_challenge(
            "38de6d2888e4df6b",
            &gateway,
            &device,
            &[9u8; 32],
            &[5u8; 32],
        );
        assert!(!verify_person_sig(&sig, &pubkey, &wrong_offer));
        assert!(!verify_person_sig(&sig, &pubkey, &replay));
        assert!(!verify_person_sig("00", &pubkey, &challenge));
    }

    fn offer_for(recipient: &str) -> PersonOffer {
        let secret = [7u8; 32];
        PersonOffer {
            t: PERSON_OFFER_TYPE.into(),
            community: "https://relay.example".into(),
            offer: crate::iroh_tunnel::pair_offer_id(&secret),
            secret: URL_SAFE_NO_PAD.encode(secret),
            endpoint_addr: "eyJpZCI6ImFiYyJ9".into(),
            expires_at: 1_900_000_000,
            recipient: recipient.into(),
        }
    }

    #[test]
    fn sealed_offers_open_only_for_their_recipient_from_their_sender() {
        let owner = [11u8; 32];
        let owner_pub = {
            let s = SecretKey::from_secret_bytes(owner).unwrap();
            Keypair::from_secret_key(&s)
                .x_only_public_key()
                .0
                .to_string()
        };
        let (member, member_pub) = test_person();
        let offer = offer_for(&member_pub);
        let sealed = seal(&owner, &offer).unwrap();
        assert!(!sealed.contains(&offer.secret), "never plaintext");
        assert_eq!(
            open(&member, &member_pub, &owner_pub, &sealed).unwrap(),
            offer
        );
        // Claimed to come from someone else: the conversation key differs.
        let (_, mallory_pub) = {
            let s = SecretKey::from_secret_bytes([12u8; 32]).unwrap();
            (
                (),
                Keypair::from_secret_key(&s)
                    .x_only_public_key()
                    .0
                    .to_string(),
            )
        };
        assert!(open(&member, &member_pub, &mallory_pub, &sealed).is_err());
        // Addressed to another person (forwarded): refused even if it decrypts.
        let sealed_other = seal(&owner, &offer_for(&owner_pub)).unwrap();
        assert!(open(&member, &member_pub, &owner_pub, &sealed_other).is_err());
        // Not a person offer: other NIP-44 plaintext never comes out.
        let secret = NostrSecretKey::from_slice(&owner).unwrap();
        let recipient = NostrPublicKey::from_hex(&member_pub).unwrap();
        let other =
            nip44::encrypt(&secret, &recipient, "{\"hello\":1}", nip44::Version::V2).unwrap();
        assert!(open(&member, &member_pub, &owner_pub, &other).is_err());
    }

    #[test]
    fn malformed_offers_are_not_sealed() {
        let (_, member_pub) = test_person();
        let mut bad = offer_for(&member_pub);
        bad.offer = "0123456789abcdef".into();
        assert!(
            seal(&[11u8; 32], &bad).is_err(),
            "offer id must match the secret"
        );
        let mut bad = offer_for(&member_pub);
        bad.community = "javascript:alert(1)".into();
        assert!(seal(&[11u8; 32], &bad).is_err());
        let mut bad = offer_for(&member_pub);
        bad.t = "other".into();
        assert!(seal(&[11u8; 32], &bad).is_err());
        let mut bad = offer_for(&member_pub);
        bad.recipient = member_pub.to_uppercase();
        assert!(seal(&[11u8; 32], &bad).is_err());
    }

    #[test]
    fn invite_reveal_adds_the_signer_member_list_and_name() {
        let proof = InviteProof::parse(
            r#"{"kind":13534,"tags":[["member","ab","member"]]}"#,
            Some(" Alex\u{7} ".into()),
        )
        .unwrap();
        assert_eq!(proof.name.as_deref(), Some("Alex"));
        let fields = reveal_fields("ff".repeat(64), &"cd".repeat(32), Some(&proof));
        assert_eq!(fields["sig"], "ff".repeat(64));
        assert_eq!(fields["signer"], "cd".repeat(32));
        assert_eq!(fields["member"]["kind"], 13534);
        assert_eq!(fields["name"], "Alex");
        // A person offer carries only the signature.
        let plain = reveal_fields("ff".repeat(64), &"cd".repeat(32), None);
        assert_eq!(plain.keys().collect::<Vec<_>>(), ["sig"]);
        // Only a member list, and not a huge one.
        assert!(InviteProof::parse(r#"{"kind":1}"#, None).is_err());
        assert!(InviteProof::parse("nope", None).is_err());
        let big = format!(
            r#"{{"kind":13534,"content":"{}"}}"#,
            "a".repeat(MAX_MEMBERSHIP_BYTES)
        );
        assert!(InviteProof::parse(&big, None).is_err());
    }
}
