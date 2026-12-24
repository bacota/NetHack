# One environment of the game: DEVEL/multihero-aws-plan.md, section 9.
# Development and production differ only in the values of the variables.

terraform {
  required_version = ">= 1.11"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }
  backend "s3" {} # deploy.sh says where, for each environment
}

provider "aws" {
  region = var.aws_region
  default_tags {
    tags = {
      Project     = "nethack-multihero"
      Environment = var.environment
    }
  }
}

data "aws_caller_identity" "current" {}

locals {
  name        = "nethack-${var.environment}"
  account     = data.aws_caller_identity.current.account_id # makes the buckets' names unique
  sources     = "${path.module}/../../multihero"
  origin_name = "origin.${var.domain_name}"
  server_port = 8080
  max_age_day = 86400
}
