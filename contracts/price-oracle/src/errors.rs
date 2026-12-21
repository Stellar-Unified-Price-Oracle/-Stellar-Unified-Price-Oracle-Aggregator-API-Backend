use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum OracleError {
    UnauthorizedSource = 1,
    AdminOnly = 2,
    AssetNotFound = 3,
    PriceTooOld = 4,
    // Issue #569 — decimals range validation (0..=18) and immutability
    InvalidDecimals = 5,
    AlreadyInitialized = 6,
    SourceAlreadyExists = 7,
    // Issue #69 — price deviation validation
    PriceDeviationTooLarge = 8,
    // Issue #67 — multi-sig admin
    NotASigner = 9,
    ProposalNotFound = 10,
    ProposalAlreadyExecuted = 11,
    AlreadyApproved = 12,
    InvalidThreshold = 13,
    ThresholdNotMet = 14,
    MultiSigNotInitialized = 15,
    // Governance errors
    GovernanceNotInitialized = 16,
    GovernanceAlreadyInitialized = 17,
    InsufficientVotingPower = 18,
    ProposalDefeated = 19,
    ProposalCancelled = 20,
    VotingNotActive = 21,
    AlreadyVoted = 22,
    TimeLockNotElapsed = 23,
    GuardianOnly = 24,
    InvalidGovernanceConfig = 25,
    InvalidMerkleProof = 26,
    BatchNonceMismatch = 27,
    BatchRootNotFound = 28,
    // Issue #375 — proxy upgrade timelock + canary
    UpgradeNotProposed = 29,
    UpgradeTimelockNotElapsed = 30,
    UpgradeAlreadyApproved = 31,
    InvalidPrice = 32,
    // Issue #379 — multi-region aware emergency pause
    ContractPaused = 33,
    // Issue #385 — Merkle batch replay resistance
    BatchEntryAlreadyApplied = 34,
    // Slashing moves real tokens, so the stake/token bookkeeping has to be
    // resolved before any transfer happens.
    StakeTokenMismatch = 35,
    StakeTokenNotRecorded = 36,
    TreasuryNotConfigured = 37,
    InvalidSlashAmount = 38,
    NoStakeToSlash = 39,
    InvalidStakeAmount = 40,
    // Issue #572 — TTL extension bounds and sub-floor validation
    InvalidTtlBounds = 41,
    TtlSubFloor = 42,
    // Issue #565 — Two-step admin handover
    NoPendingAdmin = 43,
    AdminTransferWindowElapsed = 44,
    // Issue #564 — Multi-sig proposal expiry
    ProposalExpired = 45,
    // Issue #724 — consumer-verifiable price evidence
    EvidenceVersionMismatch = 46,
    EvidenceMismatch = 47,
    EvidenceMissing = 48,
    // Issue #726 — stable contract read snapshot
    SnapshotUnavailable = 49,
    // Issue #1083 — query-fee/whitelist gate on every price-revealing read
    NotWhitelisted = 50,
    // Issue #1085 — get_price_no_older_than staleness rejection
    StalePrice = 51,
    // Issue #1084 — write for an asset not in the registered feed catalog
    UnregisteredAsset = 52,
    // Issue #724 — malformed price evidence (referenced by queries.rs)
    InvalidEvidence = 53,
    // Variants already referenced elsewhere in the crate but never declared;
    // appended so existing discriminants keep their values.
    AssetNameTooLong = 54,
    BatchIndexOutOfRange = 55,
    DuplicateSigner = 56,
    FeeTokenNotConfigured = 57,
    InsufficientSigners = 58,
    InvalidCatalogVersion = 59,
    ProposalCancelledError = 60,
    TooManySigners = 61,
    UnsupportedProposalAction = 62,
}
