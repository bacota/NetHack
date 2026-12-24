# The only public address: the page, the Lambda, and the WebSocket.

# Amazon's own policies, which have the same ids in every account:
# docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-cache-policies.html
# and using-managed-origin-request-policies.html
locals {
  cache_policies = {
    optimized = "658327ea-f89d-4fab-a63d-7e88639e58f6" # as long as the origin says
    disabled  = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
  }
  request_policies = {
    all          = "216adef6-5c7f-47e4-b989-5492eafa07d3"
    all_but_host = "b689b0a8-53d0-40ab-baf2-68738e2966ac"
  }
}

resource "aws_cloudfront_origin_access_control" "page" {
  name                              = "${local.name}-page"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# the same as those of multihero/server/host.mjs
resource "aws_cloudfront_response_headers_policy" "page" {
  name = "${local.name}-page"
  security_headers_config {
    content_security_policy {
      content_security_policy = local.page.contentSecurityPolicy
      override                = true
    }
    content_type_options {
      override = true
    }
    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }
    strict_transport_security {
      access_control_max_age_sec = 365 * local.max_age_day
      override                   = true
    }
  }
}

resource "aws_cloudfront_distribution" "main" {
  comment             = local.name
  enabled             = true
  is_ipv6_enabled     = true
  http_version        = "http2and3"
  aliases             = [var.domain_name]
  default_root_object = "index.html"

  origin {
    origin_id                = "page"
    domain_name              = aws_s3_bucket.page.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.page.id
  }

  origin {
    origin_id   = "api"
    domain_name = trimprefix(aws_apigatewayv2_api.main.api_endpoint, "https://")
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  # Not encrypted: this must change before players have passwords (plan,
  # section 11).  The address changes with every container, so CloudFront
  # shouldn't try an old one for long; the page tries again.
  origin {
    origin_id           = "server"
    domain_name         = local.origin_name
    connection_attempts = 1
    connection_timeout  = 3
    custom_origin_config {
      http_port              = local.server_port
      https_port             = 443
      origin_protocol_policy = "http-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id           = "page"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    response_headers_policy_id = aws_cloudfront_response_headers_policy.page.id
    cache_policy_id            = local.cache_policies[var.is_caching_enabled ? "optimized" : "disabled"]
  }

  ordered_cache_behavior {
    path_pattern             = "/api/*"
    target_origin_id         = "api"
    viewer_protocol_policy   = "https-only"
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = local.cache_policies.disabled
    origin_request_policy_id = local.request_policies.all_but_host
  }

  ordered_cache_behavior {
    path_pattern             = "/play"
    target_origin_id         = "server"
    viewer_protocol_policy   = "https-only"
    allowed_methods          = ["GET", "HEAD"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = local.cache_policies.disabled
    origin_request_policy_id = local.request_policies.all
  }

  viewer_certificate {
    acm_certificate_arn      = var.certificate_arn
    minimum_protocol_version = "TLSv1.2_2021"
    ssl_support_method       = "sni-only"
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }
}
