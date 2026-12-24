data "aws_route53_zone" "main" {
  zone_id = var.route53_zone_id
  lifecycle {
    postcondition {
      condition     = endswith(".${var.domain_name}.", ".${trimsuffix(self.name, ".")}.")
      error_message = "domain_name isn't in the zone route53_zone_id, which is ${self.name}"
    }
  }
}

resource "aws_route53_record" "main" {
  for_each = toset(["A", "AAAA"])
  zone_id  = data.aws_route53_zone.main.zone_id
  name     = var.domain_name
  type     = each.key
  alias {
    name                   = aws_cloudfront_distribution.main.domain_name
    zone_id                = aws_cloudfront_distribution.main.hosted_zone_id
    evaluate_target_health = false
  }
}

# where CloudFront finds the container, which writes its address here
resource "aws_route53_record" "origin" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = local.origin_name
  type    = "A"
  ttl     = 10
  records = ["192.0.2.1"] # an address that is nobody's
  lifecycle {
    ignore_changes = [records, ttl]
  }
}
