# The page: files in a private bucket that only CloudFront can read.

locals {
  page = jsondecode(file("${local.sources}/client/files.json"))
  # the page itself is index.html, the others have the names in their URLs
  page_files = { for f in local.page.files :
  f.path == "/" ? "index.html" : trimprefix(f.path, "/") => f }
}

resource "aws_s3_bucket" "page" {
  bucket        = "${local.name}-page-${local.account}"
  force_destroy = true # nothing in it that isn't in git
}

resource "aws_s3_bucket_public_access_block" "page" {
  bucket                  = aws_s3_bucket.page.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_object" "page" {
  for_each     = local.page_files
  bucket       = aws_s3_bucket.page.id
  key          = each.key
  source       = "${local.sources}/${each.value.file}"
  source_hash  = filemd5("${local.sources}/${each.value.file}")
  content_type = each.value.type
  # browsers always ask, so that they never mix two versions; deploy.sh
  # empties CloudFront's cache
  cache_control = var.is_caching_enabled ? "max-age=0, s-maxage=${local.max_age_day}" : "no-cache"
}

data "aws_iam_policy_document" "page" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.page.arn}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.main.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "page" {
  bucket = aws_s3_bucket.page.id
  policy = data.aws_iam_policy_document.page.json
}
