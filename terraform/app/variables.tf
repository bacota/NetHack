variable "environment" {
  description = "Short name of the environment, which begins the names of its resources"
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9]{1,9}$", var.environment))
    error_message = "2 to 10 lower case letters and digits, such as dev or prod."
  }
}

variable "aws_region" {
  description = "Region of everything but CloudFront"
  type        = string
}

variable "domain_name" {
  description = "Where the players go, without https://"
  type        = string
  validation {
    condition     = can(regex("^([a-z0-9-]+\\.)+[a-z]+$", var.domain_name))
    error_message = "A name such as play.example.com."
  }
}

variable "route53_zone_id" {
  description = "Hosted zone in which domain_name and origin.<domain_name> are made"
  type        = string
  validation {
    condition     = can(regex("^Z[A-Z0-9]+$", var.route53_zone_id))
    error_message = "The id of a hosted zone begins with Z."
  }
}

variable "certificate_arn" {
  description = "TLS certificate for domain_name, in us-east-1 whatever the region"
  type        = string
  validation {
    condition     = can(regex("^arn:aws:acm:us-east-1:[0-9]{12}:certificate/", var.certificate_arn))
    error_message = "CloudFront only takes certificates of ACM in us-east-1."
  }
}

variable "image_tag" {
  description = "Image of the server; deploy.sh sets it"
  type        = string
}

variable "is_caching_enabled" {
  description = "Whether CloudFront keeps the files of the page for a day"
  type        = bool
}

variable "task_cpu" {
  description = "CPU units of the container; 1024 are one processor"
  type        = number
}

variable "task_memory" {
  description = "Memory of the container in MB"
  type        = number
}

variable "max_running_games" {
  description = "More games at once are refused"
  type        = number
}

variable "idle_minutes" {
  description = "A game in which nobody makes a move for so long is saved and stopped"
  type        = number
}

variable "idle_warning_minutes" {
  description = "How long before that the players are warned"
  type        = number
  validation {
    condition     = var.idle_warning_minutes < var.idle_minutes
    error_message = "Must be less than idle_minutes."
  }
}

variable "container_linger_minutes" {
  description = "How long the container waits for another game after the last one"
  type        = number
}

variable "log_retention_days" {
  description = "How long logs are kept; one of the numbers that CloudWatch allows"
  type        = number
}

variable "can_destroy_data" {
  description = "Whether \"terraform destroy\" may delete saved games"
  type        = bool
}
