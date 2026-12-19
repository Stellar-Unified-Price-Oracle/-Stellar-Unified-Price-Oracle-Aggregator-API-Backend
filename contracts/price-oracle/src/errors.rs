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
    // Referenced by existing modules but never declared (compile fix).
    AssetNameTooLong = 50,
    BatchIndexOutOfRange = 51,
    UnsupportedProposalAction = 52,
    InvalidCatalogVersion = 53,
    DuplicateSigner = 54,
    InsufficientSigners = 55,
    TooManySigners = 56,
    FeeTokenNotConfigured = 57,
    InvalidEvidence = 58,
    NotWhitelisted = 59,
    ProposalCancelledError = 60,
    // Issue #1075 — batch leaf source does not match the root committer.
    BatchSourceMismatch = 61,
    // Issue #1078 — governed decimals rescale cannot be represented exactly.
    DecimalsRescaleOverflow = 62,
    DecimalsRescaleInexact = 63,
    FeedAlreadyRegistered = 64,
}
