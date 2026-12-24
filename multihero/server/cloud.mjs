// What the container does to AWS besides keeping games: it makes itself
// reachable, and ends its service when nobody plays.

import { DescribeNetworkInterfacesCommand, EC2Client } from '@aws-sdk/client-ec2';
import { ECSClient, UpdateServiceCommand } from '@aws-sdk/client-ecs';
import {
    ChangeResourceRecordSetsCommand, Route53Client, waitUntilResourceRecordSetsChanged,
} from '@aws-sdk/client-route-53';

const TTL_SECONDS = 10;

export class Cloud {
    #clients;
    #settings;

    // settings: { cluster, service, zoneId, originName, metadataUri }
    constructor({ settings, clients = {} }) {
        this.#settings = settings;
        this.#clients = {
            ec2: clients.ec2 ?? new EC2Client(), ecs: clients.ecs ?? new ECSClient(),
            route53: clients.route53 ?? new Route53Client(),
        };
    }

    // the public address of this task; the container only knows its private one
    async #findAddress() {
        const response = await fetch(`${this.#settings.metadataUri}/task`);
        const { Containers } = await response.json();
        const { IPv4Addresses, MACAddress } = Containers[0].Networks[0];
        const { NetworkInterfaces } = await this.#clients.ec2.send(new DescribeNetworkInterfacesCommand({
            Filters: [
                { Name: 'private-ip-address', Values: [IPv4Addresses[0]] },
                { Name: 'mac-address', Values: [MACAddress] },
            ],
        }));
        const address = NetworkInterfaces[0]?.Association?.PublicIp;
        if (!address)
            throw new Error('this container has no public address');
        return address;
    }

    // Points the name that CloudFront uses to this container, and waits until
    // all of Amazon's name servers know it.
    async publish() {
        const { zoneId, originName } = this.#settings;
        const { route53 } = this.#clients;
        const { ChangeInfo } = await route53.send(new ChangeResourceRecordSetsCommand({
            HostedZoneId: zoneId,
            ChangeBatch: { Changes: [{
                Action: 'UPSERT',
                ResourceRecordSet: {
                    Name: originName, Type: 'A', TTL: TTL_SECONDS,
                    ResourceRecords: [{ Value: await this.#findAddress() }],
                },
            }] },
        }));
        await waitUntilResourceRecordSetsChanged(
            { client: route53, minDelay: 2, maxDelay: 5, maxWaitTime: 180 }, { Id: ChangeInfo.Id });
    }

    async setDesiredCount(count) {
        const { cluster, service } = this.#settings;
        await this.#clients.ecs.send(new UpdateServiceCommand({ cluster, service, desiredCount: count }));
    }
}
