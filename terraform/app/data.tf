# The state of the games, and their saves.  multihero/shared/registry.mjs and
# multihero/server/store-aws.mjs describe what is in them.

resource "aws_dynamodb_table" "main" {
  name                        = local.name
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "pk"
  deletion_protection_enabled = !var.can_destroy_data
  attribute {
    name = "pk"
    type = "S"
  }
  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }
}

resource "aws_s3_bucket" "saves" {
  bucket        = "${local.name}-saves-${local.account}"
  force_destroy = var.can_destroy_data
}

resource "aws_s3_bucket_public_access_block" "saves" {
  bucket                  = aws_s3_bucket.saves.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "saves" {
  bucket = aws_s3_bucket.saves.id
  versioning_configuration {
    status = "Enabled"
  }
}

# every save replaces the one before; for a while, that can be undone
resource "aws_s3_bucket_lifecycle_configuration" "saves" {
  bucket     = aws_s3_bucket.saves.id
  depends_on = [aws_s3_bucket_versioning.saves]
  rule {
    id     = "old-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
    expiration {
      expired_object_delete_marker = true
    }
  }
}
