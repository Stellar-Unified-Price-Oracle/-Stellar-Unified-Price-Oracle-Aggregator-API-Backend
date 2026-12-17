# infrastructure/terraform/modules/egress-allowlist/main.tf
#
# Egress allowlist for the aggregator and API. Security groups cannot match
# hostnames, so third-party endpoints are allowed by name in an AWS Network
# Firewall stateful rule group (attach it to the VPC's firewall policy);
# security groups carry only fixed CIDR ranges and internal services.
#
# The "deny-all-other-egress" rule is enforced by the absence of a catch-all
# 0.0.0.0/0 outbound rule.  AWS SGs are default-deny for egress when you
# explicitly revoke the default outbound rule, which this module does.

terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

variable "vpc_id" {
  description = "VPC ID to attach the security group to"
  type        = string
}

variable "project_name" {
  description = "Project name prefix"
  type        = string
  default     = "stellar-oracle"
}

variable "environment" {
  description = "Deployment environment"
  type        = string
  default     = "prod"
}

variable "tags" {
  description = "Additional tags to apply to resources"
  type        = map(string)
  default     = {}
}

# ---------------------------------------------------------------------------
# Allowed endpoints come from config/egress-allowlist.json, the single source
# shared with the k8s policies (scripts/generate-egress-allowlist.mjs).
# Third-party hosts rotate IPs, so they are allowed by name through the
# Network Firewall domain list below; security groups only carry fixedCidrs.
# ---------------------------------------------------------------------------
locals {
  egress_allowlist = jsondecode(file("${path.module}/../../../../config/egress-allowlist.json"))

  fixed_cidr_rules = {
    for w in ["aggregator", "api"] : w => {
      for c in local.egress_allowlist.fixedCidrs : "${c.cidr}:${c.port}" => c
      if contains(c.workloads, w)
    }
  }

  egress_fqdns = {
    for w in ["aggregator", "api"] : w => sort([
      for e in local.egress_allowlist.endpoints : e.host if contains(e.workloads, w)
    ])
  }
}

resource "aws_networkfirewall_rule_group" "egress_fqdn_allowlist" {
  name     = "${var.project_name}-${var.environment}-egress-fqdn"
  type     = "STATEFUL"
  capacity = 100

  rule_group {
    rules_source {
      rules_source_list {
        generated_rules_type = "ALLOWLIST"
        target_types         = ["TLS_SNI", "HTTP_HOST"]
        targets              = sort(distinct([for e in local.egress_allowlist.endpoints : e.host]))
      }
    }
  }

  tags = merge(var.tags, {
    Name        = "${var.project_name}-${var.environment}-egress-fqdn"
    Environment = var.environment
    Purpose     = "oracle-egress-allowlist"
  })
}

# ---------------------------------------------------------------------------
# Aggregator egress security group
# ---------------------------------------------------------------------------
resource "aws_security_group" "aggregator_egress" {
  name        = "${var.project_name}-${var.environment}-aggregator-egress"
  description = "Aggregator outbound restricted to fixed CIDRs and internal services"
  vpc_id      = var.vpc_id

  tags = merge(var.tags, {
    Name        = "${var.project_name}-${var.environment}-aggregator-egress"
    Environment = var.environment
    Purpose     = "oracle-egress-allowlist"
  })
}

resource "aws_vpc_security_group_egress_rule" "aggregator_fixed_cidr" {
  for_each = local.fixed_cidr_rules["aggregator"]

  security_group_id = aws_security_group.aggregator_egress.id
  description       = each.value.reason
  ip_protocol       = "tcp"
  from_port         = each.value.port
  to_port           = each.value.port
  cidr_ipv4         = each.value.cidr

  tags = {
    Name    = "${var.project_name}-egress-${replace(each.key, "/[/:.]/", "-")}"
    Purpose = "oracle-egress"
  }
}

# Internal VPC egress — allow the aggregator to reach the DB and Redis
resource "aws_vpc_security_group_egress_rule" "internal_postgres" {
  security_group_id = aws_security_group.aggregator_egress.id
  description       = "Internal egress: PostgreSQL / TimescaleDB"
  ip_protocol       = "tcp"
  from_port         = 5432
  to_port           = 5432
  cidr_ipv4         = data.aws_vpc.selected.cidr_block

  tags = { Name = "${var.project_name}-egress-postgres" }
}

resource "aws_vpc_security_group_egress_rule" "internal_redis" {
  security_group_id = aws_security_group.aggregator_egress.id
  description       = "Internal egress: Redis"
  ip_protocol       = "tcp"
  from_port         = 6379
  to_port           = 6380
  cidr_ipv4         = data.aws_vpc.selected.cidr_block

  tags = { Name = "${var.project_name}-egress-redis" }
}

# DNS resolution (AWS-provided resolver)
resource "aws_vpc_security_group_egress_rule" "dns_udp" {
  security_group_id = aws_security_group.aggregator_egress.id
  description       = "DNS UDP to AWS resolver"
  ip_protocol       = "udp"
  from_port         = 53
  to_port           = 53
  cidr_ipv4         = "169.254.169.253/32"

  tags = { Name = "${var.project_name}-egress-dns-udp" }
}

resource "aws_vpc_security_group_egress_rule" "dns_tcp" {
  security_group_id = aws_security_group.aggregator_egress.id
  description       = "DNS TCP to AWS resolver"
  ip_protocol       = "tcp"
  from_port         = 53
  to_port           = 53
  cidr_ipv4         = "169.254.169.253/32"

  tags = { Name = "${var.project_name}-egress-dns-tcp" }
}

# ---------------------------------------------------------------------------
# API egress security group — narrower; only needs Stellar RPC + internal
# ---------------------------------------------------------------------------
resource "aws_security_group" "api_egress" {
  name        = "${var.project_name}-${var.environment}-api-egress"
  description = "API outbound restricted to fixed CIDRs and internal services"
  vpc_id      = var.vpc_id

  tags = merge(var.tags, {
    Name        = "${var.project_name}-${var.environment}-api-egress"
    Environment = var.environment
    Purpose     = "api-egress-allowlist"
  })
}

resource "aws_vpc_security_group_egress_rule" "api_fixed_cidr" {
  for_each = local.fixed_cidr_rules["api"]

  security_group_id = aws_security_group.api_egress.id
  description       = each.value.reason
  ip_protocol       = "tcp"
  from_port         = each.value.port
  to_port           = each.value.port
  cidr_ipv4         = each.value.cidr

  tags = { Name = "${var.project_name}-api-egress-${replace(each.key, "/[/:.]/", "-")}" }
}

resource "aws_vpc_security_group_egress_rule" "api_internal_postgres" {
  security_group_id = aws_security_group.api_egress.id
  description       = "Internal egress: PostgreSQL"
  ip_protocol       = "tcp"
  from_port         = 5432
  to_port           = 5432
  cidr_ipv4         = data.aws_vpc.selected.cidr_block

  tags = { Name = "${var.project_name}-api-egress-postgres" }
}

resource "aws_vpc_security_group_egress_rule" "api_internal_redis" {
  security_group_id = aws_security_group.api_egress.id
  description       = "Internal egress: Redis"
  ip_protocol       = "tcp"
  from_port         = 6379
  to_port           = 6380
  cidr_ipv4         = data.aws_vpc.selected.cidr_block

  tags = { Name = "${var.project_name}-api-egress-redis" }
}

resource "aws_vpc_security_group_egress_rule" "api_dns_udp" {
  security_group_id = aws_security_group.api_egress.id
  description       = "DNS UDP to AWS resolver"
  ip_protocol       = "udp"
  from_port         = 53
  to_port           = 53
  cidr_ipv4         = "169.254.169.253/32"

  tags = { Name = "${var.project_name}-api-egress-dns-udp" }
}

resource "aws_vpc_security_group_egress_rule" "api_dns_tcp" {
  security_group_id = aws_security_group.api_egress.id
  description       = "DNS TCP to AWS resolver"
  ip_protocol       = "tcp"
  from_port         = 53
  to_port           = 53
  cidr_ipv4         = "169.254.169.253/32"

  tags = { Name = "${var.project_name}-api-egress-dns-tcp" }
}

data "aws_vpc" "selected" {
  id = var.vpc_id
}

# ---------------------------------------------------------------------------
# Outputs
# ---------------------------------------------------------------------------
output "aggregator_egress_sg_id" {
  description = "Security group ID for the aggregator egress allowlist"
  value       = aws_security_group.aggregator_egress.id
}

output "api_egress_sg_id" {
  description = "Security group ID for the API egress allowlist"
  value       = aws_security_group.api_egress.id
}

output "egress_fqdn_rule_group_arn" {
  description = "Network Firewall rule group allowing the third-party egress FQDNs"
  value       = aws_networkfirewall_rule_group.egress_fqdn_allowlist.arn
}

output "egress_fqdns" {
  description = "Allowed third-party egress hostnames per workload"
  value       = local.egress_fqdns
}
