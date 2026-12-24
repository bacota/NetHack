# What both environments use: the repository for the images of the server.
# The bucket for Terraform's state is made by deploy.sh, because Terraform
# needs it before it can make anything.

terraform {
  required_version = ">= 1.11"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
  backend "s3" {} # deploy.sh says where
}

variable "aws_region" {
  description = "Region of both environments"
  type        = string
}

provider "aws" {
  region = var.aws_region
  default_tags {
    tags = { Project = "nethack-multihero" }
  }
}

resource "aws_ecr_repository" "server" {
  name = "nethack-multihero"
  # production gets exactly the image that was tried in development
  image_tag_mutability = "IMMUTABLE"
}

resource "aws_ecr_lifecycle_policy" "server" {
  repository = aws_ecr_repository.server.name
  policy = jsonencode({
    # What the first rule is about, the second doesn't touch: however many
    # images are tried in development, production keeps its own.
    rules = [
      {
        rulePriority = 1
        description  = "keep the last 10 images of production"
        selection = {
          tagStatus = "tagged", tagPrefixList = ["prod-"], countType = "imageCountMoreThan", countNumber = 10
        }
        action = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "keep the last 20 others"
        selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 20 }
        action       = { type = "expire" }
      },
    ]
  })
}

output "repository_url" {
  value = aws_ecr_repository.server.repository_url
}
