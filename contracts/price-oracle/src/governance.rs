use soroban_sdk::{contract, contractimpl, Address, Env, String};

use crate::errors::OracleError;
use crate::events::{
    GovCancelled, GovQueued, GovVoted, GovernanceEmergencyExecuted, GovernanceProposalExecuted,
    GovernanceProposed,
};
use crate::storage;
use crate::types::{GovernanceConfig, GovernanceProposal, ProposalAction, ProposalStatus};

// SEP-41 token interface — only the balance query is needed.
mod token {
    use soroban_sdk::{contractclient, Address, Env};

    #[contractclient(name = "TokenClient")]
    #[allow(dead_code)] // consumed by the contractclient macro; only TokenClient is called
    pub trait Token {
        fn balance(env: Env, id: Address) -> i128;
    }
}

use token::TokenClient;

// ── Helpers ──────────────────────────────────────────────────────────────────

fn require_gov(env: &Env) -> Result<GovernanceConfig, OracleError> {
    storage::get_gov_config(env).ok_or(OracleError::GovernanceNotInitialized)
}

fn voting_power(env: &Env, config: &GovernanceConfig, account: &Address) -> i128 {
    TokenClient::new(env, &config.token).balance(account)
}

fn resolve_proposal(env: &Env, proposal: &mut GovernanceProposal, config: &GovernanceConfig) {
    if matches!(proposal.status, ProposalStatus::Active) {
        let now = env.ledger().timestamp();
        if now >= proposal.voting_end {
            let quorum_met = proposal.votes_for + proposal.votes_against >= config.quorum;
            if quorum_met && proposal.votes_for > proposal.votes_against {
                proposal.status = ProposalStatus::Queued;
                proposal.execution_time = proposal.voting_end + config.timelock_delay;
            } else {
                proposal.status = ProposalStatus::Defeated;
            }
        }
    }
}

fn apply_action(env: &Env, action: &ProposalAction) {
    match action {
        ProposalAction::SetAdmin(new_admin) | ProposalAction::TransferAdmin(new_admin) => {
            storage::set_admin(env, new_admin);
        }
        ProposalAction::AddOracleSource(source, name) | ProposalAction::AddSource(source, name) => {
            storage::add_source(env, source, name);
        }
        ProposalAction::RemoveOracleSource(source) | ProposalAction::RemoveSource(source) => {
            storage::remove_source(env, source);
        }
        ProposalAction::SetTrustedAsset(asset, trusted) => {
            storage::set_trusted_asset(env, asset, *trusted);
        }
        ProposalAction::UpdateGovernanceConfig(new_config) => {
            storage::set_gov_config(env, new_config);
        }
        _ => {}
    }
}

// ── Contract ─────────────────────────────────────────────────────────────────

#[contract]
pub struct GovernanceContract;

#[contractimpl]
impl GovernanceContract {
    /// Bootstrap the governance contract.  Sets the initial admin and governance
    /// config in a single call.  Can only be called once.
    pub fn initialize(
        env: Env,
        admin: Address,
        config: GovernanceConfig,
    ) -> Result<(), OracleError> {
        admin.require_auth();

        if storage::get_gov_config(&env).is_some() {
            return Err(OracleError::GovernanceAlreadyInitialized);
        }

        validate_config(&config)?;
        storage::set_admin(&env, &admin);
        storage::set_gov_config(&env, &config);
        Ok(())
    }

    /// Create a new proposal.  Caller must hold ≥ `proposal_threshold` tokens.
    pub fn propose(
        env: Env,
        proposer: Address,
        action: ProposalAction,
        description: String,
    ) -> Result<u32, OracleError> {
        proposer.require_auth();
        let config = require_gov(&env)?;

        let power = voting_power(&env, &config, &proposer);
        if power < config.proposal_threshold {
            return Err(OracleError::InsufficientVotingPower);
        }

        let id = storage::increment_proposal_count(&env);
        let now = env.ledger().timestamp();

        let proposal = GovernanceProposal {
            id,
            proposer: proposer.clone(),
            action,
            description,
            votes_for: 0,
            votes_against: 0,
            voting_start: now,
            voting_end: now + config.voting_period,
            execution_time: now + config.voting_period + config.timelock_delay,
            status: ProposalStatus::Active,
        };

        storage::set_gov_proposal(&env, &proposal);

        GovernanceProposed {
            proposer,
            proposal_id: id,
        }
        .publish(&env);

        Ok(id)
    }

    /// Cast a vote on an active proposal.
    /// `support = true` → vote for; `support = false` → vote against.
    pub fn vote(
        env: Env,
        voter: Address,
        proposal_id: u32,
        support: bool,
    ) -> Result<(), OracleError> {
        voter.require_auth();
        let config = require_gov(&env)?;

        let mut proposal =
            storage::get_gov_proposal(&env, proposal_id).ok_or(OracleError::ProposalNotFound)?;

        let now = env.ledger().timestamp();
        if !matches!(proposal.status, ProposalStatus::Active)
            || now < proposal.voting_start
            || now >= proposal.voting_end
        {
            return Err(OracleError::VotingNotActive);
        }

        if storage::has_voted(&env, proposal_id, &voter) {
            return Err(OracleError::AlreadyVoted);
        }

        let power = voting_power(&env, &config, &voter);
        if support {
            proposal.votes_for += power;
        } else {
            proposal.votes_against += power;
        }

        storage::record_vote(&env, proposal_id, &voter, support);
        storage::set_gov_proposal(&env, &proposal);
        GovVoted {
            proposal_id,
            voter,
            support,
        }
        .publish(&env);
        Ok(())
    }

    /// Queue a passed proposal (transitions Active→Queued after voting_end).
    /// Anyone can call this once the voting window has closed.
    pub fn queue(env: Env, proposal_id: u32) -> Result<(), OracleError> {
        let config = require_gov(&env)?;

        let mut proposal =
            storage::get_gov_proposal(&env, proposal_id).ok_or(OracleError::ProposalNotFound)?;

        resolve_proposal(&env, &mut proposal, &config);

        match proposal.status {
            ProposalStatus::Queued | ProposalStatus::Ready => {
                storage::set_gov_proposal(&env, &proposal);
                GovQueued {
                    proposal_id,
                    execution_time: proposal.execution_time,
                }
                .publish(&env);
                Ok(())
            }
            // Soroban rolls back all storage writes when a call returns an
            // error, so a defeated proposal is deliberately *not* persisted
            // here.  It is instead observable as `Defeated` through
            // `get_proposal`, which computes the resolution on read.
            ProposalStatus::Defeated => Err(OracleError::ProposalDefeated),
            ProposalStatus::Executed => Err(OracleError::ProposalAlreadyExecuted),
            ProposalStatus::Cancelled => Err(OracleError::ProposalCancelled),
            ProposalStatus::Active => Err(OracleError::VotingNotActive),
        }
    }

    /// Execute a queued proposal whose time-lock has elapsed.
    pub fn execute(env: Env, proposal_id: u32) -> Result<(), OracleError> {
        let config = require_gov(&env)?;

        let mut proposal =
            storage::get_gov_proposal(&env, proposal_id).ok_or(OracleError::ProposalNotFound)?;

        resolve_proposal(&env, &mut proposal, &config);

        match proposal.status {
            ProposalStatus::Queued | ProposalStatus::Ready => {}
            ProposalStatus::Executed => return Err(OracleError::ProposalAlreadyExecuted),
            ProposalStatus::Cancelled => return Err(OracleError::ProposalCancelled),
            ProposalStatus::Defeated => return Err(OracleError::ProposalDefeated),
            ProposalStatus::Active => return Err(OracleError::VotingNotActive),
        }

        let now = env.ledger().timestamp();
        if now < proposal.execution_time {
            return Err(OracleError::TimeLockNotElapsed);
        }

        proposal.status = ProposalStatus::Executed;
        storage::set_gov_proposal(&env, &proposal);

        apply_action(&env, &proposal.action);

        GovernanceProposalExecuted {
            proposal_id,
            executed_at: env.ledger().timestamp(),
        }
        .publish(&env);

        Ok(())
    }

    /// Cancel a proposal.  Only the original proposer or the contract admin may cancel.
    pub fn cancel(env: Env, caller: Address, proposal_id: u32) -> Result<(), OracleError> {
        caller.require_auth();
        require_gov(&env)?;

        let mut proposal =
            storage::get_gov_proposal(&env, proposal_id).ok_or(OracleError::ProposalNotFound)?;

        match proposal.status {
            ProposalStatus::Executed => return Err(OracleError::ProposalAlreadyExecuted),
            ProposalStatus::Cancelled => return Err(OracleError::ProposalCancelled),
            _ => {}
        }

        let is_proposer = proposal.proposer == caller;
        let is_admin = storage::verify_admin(&env, &caller).is_ok();
        if !is_proposer && !is_admin {
            return Err(OracleError::AdminOnly);
        }

        proposal.status = ProposalStatus::Cancelled;
        storage::set_gov_proposal(&env, &proposal);
        GovCancelled {
            proposal_id,
            caller,
        }
        .publish(&env);
        Ok(())
    }

    /// Emergency override: the guardian bypasses the time-lock and executes immediately.
    /// Intended for critical fixes (e.g. a compromised oracle source).
    pub fn emergency_execute(
        env: Env,
        guardian: Address,
        proposal_id: u32,
    ) -> Result<(), OracleError> {
        guardian.require_auth();
        let config = require_gov(&env)?;

        if guardian != config.guardian {
            return Err(OracleError::GuardianOnly);
        }

        let mut proposal =
            storage::get_gov_proposal(&env, proposal_id).ok_or(OracleError::ProposalNotFound)?;

        match proposal.status {
            ProposalStatus::Executed => return Err(OracleError::ProposalAlreadyExecuted),
            ProposalStatus::Cancelled => return Err(OracleError::ProposalCancelled),
            _ => {}
        }

        proposal.status = ProposalStatus::Executed;
        storage::set_gov_proposal(&env, &proposal);

        apply_action(&env, &proposal.action);

        GovernanceEmergencyExecuted {
            guardian,
            proposal_id,
        }
        .publish(&env);

        Ok(())
    }

    /// Read a proposal by id.
    ///
    /// The stored status is only ever finalised by a successful `queue`/
    /// `execute` call (Soroban reverts storage on error), so a proposal whose
    /// voting window has closed is resolved here on read: callers see the
    /// would-be status (`Queued` / `Defeated`) even before anyone queues it.
    pub fn get_proposal(env: Env, proposal_id: u32) -> Option<GovernanceProposal> {
        let mut proposal = storage::get_gov_proposal(&env, proposal_id)?;
        if matches!(proposal.status, ProposalStatus::Active) {
            if let Some(config) = storage::get_gov_config(&env) {
                resolve_proposal(&env, &mut proposal, &config);
            }
        }
        Some(proposal)
    }

    /// Total number of proposals created (also the id of the most recent one).
    pub fn proposal_count(env: Env) -> u32 {
        storage::get_proposal_count(&env)
    }

    /// Check whether `voter` has already voted on `proposal_id`.
    pub fn has_voted(env: Env, proposal_id: u32, voter: Address) -> bool {
        storage::has_voted(&env, proposal_id, &voter)
    }

    /// Return the current governance configuration.
    pub fn get_governance_config(env: Env) -> Option<GovernanceConfig> {
        storage::get_gov_config(&env)
    }

    /// Issue #376 — extend this contract instance's TTL (covers GovConfig and
    /// every GovernanceProposal, which live in instance storage). Permissionless
    /// for the same reason as PriceOracleContract's extend_instance_ttl.
    pub fn extend_instance_ttl(env: Env, threshold: u32, extend_to: u32) {
        let _ = storage::extend_instance_ttl(&env, &env.current_contract_address(), threshold, extend_to);
    }
}

// ── Validation ────────────────────────────────────────────────────────────────

fn validate_config(config: &GovernanceConfig) -> Result<(), OracleError> {
    if config.voting_period == 0 || config.quorum <= 0 || config.proposal_threshold <= 0 {
        return Err(OracleError::InvalidGovernanceConfig);
    }
    Ok(())
}
