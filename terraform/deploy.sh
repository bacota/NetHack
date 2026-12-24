#!/bin/bash
# Bring the game to AWS.  README.md here says what must be there first.
#
#   deploy.sh [--yes] setup       once per account: the bucket for Terraform's
#                                 state, and the repository for images
#   deploy.sh [--yes] dev         build an image from the working tree, and
#                                 deploy it to development
#   deploy.sh [--yes] prod        deploy the image that was built for
#                                 development from this same commit
#   deploy.sh check ENV           play a short game there
#
# It shows what it would change and asks before it does; --yes answers.
set -euo pipefail

top=$(cd "$(dirname "$0")/.." && pwd)
here=$top/terraform
repository=nethack-multihero
# what the engine is made of, as in multihero/container/Dockerfile
engine=(dat doc include nhlua src sys util win)

die() { echo "deploy.sh: $*" >&2; exit 1; }
say() { echo "== $*"; }
usage() { sed -n '2,/^$/{s/^# \{0,1\}//p}' "$0" >&2; exit 2; }

is_confirmed() {
    [ -z "$yes" ] || return 0
    local answer
    read -r -p "$1 [y/N] " answer || return 1
    [[ $answer = [yY]* ]]
}

need() {
    local tool
    for tool; do
        command -v "$tool" >/dev/null || die "$tool isn't installed"
    done
}

# a value from a file of variables
value() { sed -n "s/^ *$2 *= *\"\\{0,1\\}\\([^\"#]*[^\"# ]\\)\"\\{0,1\\} *\\(#.*\\)\\{0,1\\}\$/\\1/p" "$1"; }

# the variables of an environment, and the account
load() {
    vars=$here/environments/$1.tfvars
    [ -f "$vars" ] || die "$vars is missing: copy $1.tfvars.example and fill it in"
    ! grep -vE '^ *#' "$vars" | grep -nE 'example\.com|ZEXAMPLE|000000000000' >&2 \
        || die "$vars still has values of the example"
    # the state must never be that of another environment
    [ "$(value "$vars" environment)" = "$1" ] || die "$vars is for another environment"
    region=$(value "$vars" aws_region)
    [ -n "$region" ] || die "$vars has no aws_region"
    export AWS_REGION=$region AWS_PAGER=
    account=$(aws sts get-caller-identity --query Account --output text) \
        || die "aws has no valid credentials"
    [[ $(value "$vars" certificate_arn) = *:"$account":* ]] \
        || die "the certificate isn't in account $account, for which aws has credentials"
    state=$repository-state-$account
}

has_state_bucket() { aws s3api head-bucket --bucket "$state" >/dev/null 2>&1; }

# terraform init, with the state of $2 for the configuration in $1
init() {
    export TF_DATA_DIR=$here/$1/.terraform/$2 TF_IN_AUTOMATION=1
    terraform -chdir="$here/$1" init -input=false -reconfigure \
        -backend-config="bucket=$state" -backend-config="key=$2.tfstate" \
        -backend-config="region=$region" -backend-config=use_lockfile=true \
        -backend-config=encrypt=true >/dev/null
}

# plan, ask, and apply; the other arguments are for the plan
apply() {
    local dir=$1 question=$2 plan status=0
    shift 2
    plan=$(mktemp "${TMPDIR:-/tmp}/nethack.XXXXXX.tfplan")
    # shellcheck disable=SC2064
    trap "rm -f '$plan'" EXIT
    terraform -chdir="$here/$dir" plan -input=false -detailed-exitcode -out="$plan" "$@" || status=$?
    case $status in
    0) say "nothing to change" ;;
    2)  is_confirmed "$question" || die "nothing has been changed"
        terraform -chdir="$here/$dir" apply -input=false "$plan" ;;
    *) exit "$status" ;;
    esac
    rm -f "$plan"
}

output() { terraform -chdir="$here/app" output -raw "$1" 2>/dev/null; }

setup() {
    need aws terraform
    load dev
    say "account $account, region $region"
    if ! has_state_bucket; then
        is_confirmed "Create the bucket $state for Terraform's state?" || die "nothing has been changed"
        local where=()
        [ "$region" = us-east-1 ] || where=(--create-bucket-configuration "LocationConstraint=$region")
        aws s3api create-bucket --bucket "$state" "${where[@]}" >/dev/null
    fi
    # again if it was interrupted here the last time
    aws s3api put-public-access-block --bucket "$state" --public-access-block-configuration \
        BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
    aws s3api put-bucket-versioning --bucket "$state" --versioning-configuration Status=Enabled
    init shared shared
    apply shared "Create this in account $account?" -var="aws_region=$region"
}

# what has been changed since the commit, or isn't in it
changes() {
    git -C "$top" status --porcelain --untracked-files=no -- "${engine[@]}" multihero terraform
    git -C "$top" ls-files -o --exclude-standard -- multihero terraform
}

# the files of the image: of the engine only those that git knows
context() {
    (cd "$top" && {
        git ls-files -z -- "${engine[@]}"
        git ls-files -z -co --exclude-standard -- multihero
    } | while IFS= read -r -d '' file; do
        [ ! -e "$file" ] || printf '%s\0' "$file"
    done | sort -zu | tar --null --no-recursion -T - --sort=name --owner=0 --group=0 --mtime=@0 -c)
}

has_image() {
    aws ecr describe-images --repository-name "$repository" --image-ids "imageTag=$1" >/dev/null 2>&1
}

# Give the image a name for production, which the repository keeps longer
# (terraform/shared).
name_for_prod() {
    local manifest
    has_image "prod-$tag" && return
    manifest=$(aws ecr batch-get-image --repository-name "$repository" \
        --image-ids "imageTag=$tag" --query 'images[0].imageManifest' --output text)
    aws ecr put-image --repository-name "$repository" --image-tag "prod-$tag" \
        --image-manifest "$manifest" >/dev/null
}

build() {
    local url=$account.dkr.ecr.$region.amazonaws.com
    # the engine has the date of its last commit, so that the same sources give
    # the same engine
    say "building the image $tag"
    # one image, without a list around it that names other things too
    export BUILDX_NO_DEFAULT_ATTESTATIONS=1
    context | docker build --platform linux/amd64 -t "$url/$repository:$tag" \
        --build-arg "SOURCE_DATE_EPOCH=$(git -C "$top" log -1 --format=%ct -- "${engine[@]}")" \
        -f multihero/container/Dockerfile -
    aws ecr get-login-password | docker login --username AWS --password-stdin "$url"
    docker push "$url/$repository:$tag"
}

deploy() {
    local env=$1 changed question games table
    need aws terraform git npm node tar
    load "$env"
    say "$env in account $account, region $region"
    has_state_bucket || die "run \"deploy.sh setup\" first"
    (cd "$top/multihero" && npm ls --omit=dev >/dev/null 2>&1) \
        || die "run \"npm ci\" in multihero first"
    tag=$(git -C "$top" rev-parse --short=12 HEAD)
    changed=$(changes)
    if [ "$env" = prod ]; then
        [ -z "$changed" ] || die "production gets only what is committed, but there are changes:
$changed"
        has_image "$tag" || die "there is no image of commit $tag: run \"deploy.sh dev\" first and try it there"
        name_for_prod
        tag=prod-$tag
    else
        [ -z "$changed" ] || tag=$tag-changed-$(context | sha256sum | cut -c1-12)
        if ! has_image "$tag"; then
            need docker
            docker info >/dev/null 2>&1 || die "docker doesn't run, or you may not use it"
            build       # before the service looks for it
        fi
    fi
    init app "$env"
    question="Change $env in account $account?"
    if table=$(output table) && [ -n "$table" ]; then
        # shellcheck disable=SC2016
        games=$(aws dynamodb scan --table-name "$table" --select COUNT --consistent-read \
            --filter-expression '#s = :r AND attribute_exists(#o)' \
            --expression-attribute-names '{"#s":"state","#o":"owner"}' \
            --expression-attribute-values '{":r":{"S":"running"}}' --query Count --output text)
        [ "$games" = 0 ] || question="$games games are running. If the server changes, they are saved, and
go on after a minute or two.  $question"
    fi
    apply app "$question" -var-file="$vars" -var="image_tag=$tag"
    say "emptying CloudFront's cache"
    local distribution id
    distribution=$(output distribution_id)
    id=$(aws cloudfront create-invalidation --distribution-id "$distribution" --paths '/*' \
        --query Invalidation.Id --output text)
    aws cloudfront wait invalidation-completed --distribution-id "$distribution" --id "$id"
    check "$env"
}

check() {
    need node
    [ -f "$here/environments/$1.tfvars" ] || die "there is no environment $1"
    say "checking $1"
    node "$top/multihero/test/check.mjs" "https://$(value "$here/environments/$1.tfvars" domain_name)"
}

yes=
[ "${1:-}" != --yes ] || { yes=1; shift; }
case "${1:-} $#" in
"setup 1") setup ;;
"dev 1"|"prod 1") deploy "$1" ;;
"check 2") check "$2" ;;
*) usage ;;
esac
