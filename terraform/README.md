# The game on AWS

`DEVEL/multihero-aws-plan.md` explains how it works and why. In short: a page on CloudFront, a
Lambda that decides who may play what, and one container that the Lambda starts when somebody wants
to play. It stops by itself when nobody does. Nothing runs, and next to nothing is paid, while nobody
plays.

| | |
|---|---|
| `shared/` | the repository for the server's images, used by both environments |
| `app/` | everything else, once for each environment |
| `environments/` | the values of the variables; `*.tfvars` are ignored by git |
| `deploy.sh` | does everything below |

## The first time

You need `docker` (with the right to use it), `terraform` 1.11 or later, the `aws` command with
credentials for the account, `node` 24 and `npm`.

1. **A domain.** A hosted zone in Route 53. Development and production can share one.
2. **Certificates** in ACM, in the region `us-east-1` whatever the region of the rest, for the names under
   which the game will be reached. One for `*.example.com` covers both.
3. **Values:** copy `environments/dev.tfvars.example` to `environments/dev.tfvars`, and the same for
   `prod`. Fill in `domain_name`, `route53_zone_id` and `certificate_arn`, and the region if you like.
   Both environments must be in the same region, because they share the images.
4. In `multihero`: `npm ci`
5. `terraform/deploy.sh setup` makes the bucket for Terraform's state and the repository for images.
6. `terraform/deploy.sh dev`, and when you like what you see, `terraform/deploy.sh prod`.

The script shows what Terraform is going to change and asks before it does anything. A new CloudFront
distribution takes several minutes. At the end the script plays a short game on the real thing and says
how long everything took.

**Still to be measured** at the first deployment (`DEVEL/multihero-aws-plan.md`, section 13, stage 7),
because it can't be found out without AWS:

- `deploy.sh check dev` a few times, each after the container has stopped by itself: how long the start
  takes, and whether it says "connected after ... failures". Then CloudFront remembers the address of the
  last container for a while. The page tries again for five minutes.
- `node multihero/test/check.mjs https://dev... --quiet 14`: whether a WebSocket survives while nobody types.

## A new version

    terraform/deploy.sh dev     # builds an image of the working tree
    terraform/deploy.sh prod    # takes the image that dev has built from the same commit

Production only gets what is committed and has been deployed to development. Games that are running
are saved, and go on in the new container after a minute or two; the pages connect again by themselves.

If only the page or the Lambda has changed, the container is replaced all the same, because the image has
the name of the commit.

**A saved game needs the engine that saved it.** The server keeps every engine in the bucket for saved games
(`.engines/`) and uses the right one for each game. Don't delete them.

## Looking after it

`terraform/deploy.sh check dev` plays a short game. The commands below use these names:

    env=dev; table=nethack-$env; cluster=nethack-$env; service=nethack-$env
    bucket=nethack-$env-saves-$(aws sts get-caller-identity --query Account --output text)

**What the server says:** `aws logs tail /ecs/nethack-$env --follow`, and the Lambda:
`aws logs tail /aws/lambda/nethack-$env`.

**Is it running?**

    aws ecs describe-services --cluster $cluster --services $service \
        --query 'services[0].[desiredCount,runningCount]'

**Stop it.** Games are saved. The next player starts it again.

    aws ecs update-service --cluster $cluster --service $service --desired-count 0

**The games:** `aws dynamodb scan --table-name $table`

**Free the name of a saved game that nobody wants any more.** Only when the game isn't running, that is,
when its record has no `owner`. The name is in lower case.

    aws dynamodb delete-item --table-name $table \
        --key '{"pk":{"S":"game#friday night"}}' \
        --condition-expression 'attribute_not_exists(#o)' \
        --expression-attribute-names '{"#o":"owner"}'

**Bring back an older save.** The bucket keeps every save for 30 days after it was replaced. A save is
called `NAME/ID/TURN-XXXX`: the name of the game in lower case, its `id` (in its record), and the turn. If
there is more than one `ID`, the others are earlier games with that name.

1. Make sure that the game isn't running (no `owner`).
2. `aws s3api list-object-versions --bucket $bucket --prefix "friday night/"`
3. Copy the version you want back to its own name:

        aws s3api copy-object --bucket $bucket --key "friday night/ID/TURN-XXXX" \
            --copy-source "$bucket/friday night/ID/TURN-XXXX?versionId=VERSION"

4. In the record, set `saved.object` to that name, and `saved.turn` to the turn. `saved.fates` says which
   heroes were dead at that moment (`null` for the living); correct it and `places` if somebody has died
   since. `engine` stays as it is: a game keeps the engine it began with.

## Removing an environment

    cd terraform/app
    export TF_DATA_DIR=$PWD/.terraform/dev      # as deploy.sh leaves it
    terraform destroy -var-file=../environments/dev.tfvars -var=image_tag=none

For production this stops at the saved games, because `can_destroy_data` is `false`. That is on purpose.

## What it costs

About $1 a month for some 50 hours of play in both environments together, without the hosted zone; the plan
has the details. A container costs 1.7 cents an hour with its address, and there is never more than one
in each environment.

## Tests

    cd terraform/app && terraform init -backend=false

Then `npm test` in `multihero` also checks these files, with a provider that only pretends to be AWS
(`terraform.test.mjs`), and the script, with stand-ins for the programs it calls (`deploy.test.mjs`).
