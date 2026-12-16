import type { SesClients } from "@/platform/email-providers/ses/ses-adapter";

export function awsError(name: string, status?: number) {
  return Object.assign(new Error(name), { name, ...(status ? { $metadata: { httpStatusCode: status } } : {}) });
}

/** AWS in memory, recording each command by name. */
export function fakeAws(
  options: { receives?: boolean; sandbox?: boolean; foreignRule?: boolean; account?: string; domain?: string } = {},
) {
  const domain = options.domain ?? "example.org";
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const world = {
    identity: null as null | { tokens: string[]; status: string; verified: boolean },
    configurationSets: new Map<string, { enabled: boolean; destination: boolean }>(),
    ruleSet: null as null | string,
    rules: (options.foreignRule
      ? [{ Name: "theirs", Enabled: true, Recipients: [domain] }]
      : []) as Array<Record<string, unknown>>,
    topics: new Set<string>(),
    queues: new Set<string>(),
    buckets: new Set<string>(),
    /** Drop-box files by bucket. */
    objects: new Map<string, Set<string>>(),
    /** Receipt rule sets that aren't active, by name. */
    inactiveSets: new Map<string, Array<Record<string, unknown>>>(),
  };
  const rulesOf = (set: string) => (set === world.ruleSet ? world.rules : world.inactiveSets.get(set));
  if (options.foreignRule) world.ruleSet = "their-set";
  const handler = async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = command.constructor.name.replace(/Command$/, "");
    const input = command.input;
    calls.push({ name, input });
    switch (name) {
      case "GetCallerIdentity":
        return { Account: options.account ?? "123456789012" };
      case "GetAccount":
        return { ProductionAccessEnabled: !options.sandbox, SendingEnabled: true };
      case "GetEmailIdentity":
        if (!world.identity) throw awsError("NotFoundException", 404);
        return {
          VerifiedForSendingStatus: world.identity.verified,
          DkimAttributes: { Status: world.identity.status, Tokens: world.identity.tokens },
        };
      case "CreateEmailIdentity":
        if (world.identity) throw awsError("AlreadyExistsException", 400);
        world.identity = { tokens: ["tok1", "tok2", "tok3"], status: "PENDING", verified: false };
        return {};
      case "GetConfigurationSet": {
        const set = world.configurationSets.get(input.ConfigurationSetName as string);
        if (!set) throw awsError("NotFoundException", 404);
        return { SendingOptions: { SendingEnabled: set.enabled } };
      }
      case "CreateConfigurationSet":
        world.configurationSets.set(input.ConfigurationSetName as string, { enabled: true, destination: false });
        return {};
      case "CreateConfigurationSetEventDestination": {
        const set = world.configurationSets.get(input.ConfigurationSetName as string)!;
        if (set.destination) throw awsError("AlreadyExistsException", 400);
        set.destination = true;
        return {};
      }
      case "UpdateConfigurationSetEventDestination":
        return {};
      case "PutConfigurationSetSendingOptions":
        world.configurationSets.get(input.ConfigurationSetName as string)!.enabled = input.SendingEnabled as boolean;
        return {};
      case "DescribeActiveReceiptRuleSet":
        if (options.receives === false) throw awsError("InvalidAction", 400);
        return world.ruleSet ? { Metadata: { Name: world.ruleSet }, Rules: world.rules } : {};
      case "CreateReceiptRuleSet":
        return {};
      case "SetActiveReceiptRuleSet":
        world.ruleSet = input.RuleSetName as string;
        return {};
      case "DescribeReceiptRule":
        // The name the real SDK gives it, not the wire code.
        throw awsError("RuleDoesNotExistException", 400);
      case "CreateReceiptRule":
        world.rules.unshift(input.Rule as Record<string, unknown>);
        return {};
      case "UpdateReceiptRule": {
        const rule = input.Rule as Record<string, unknown>;
        world.rules = world.rules.map((item) => (item.Name === rule.Name ? rule : item));
        return {};
      }
      case "CreateTopic":
        world.topics.add(input.Name as string);
        return { TopicArn: `arn:aws:sns:eu-west-1:${options.account ?? "123456789012"}:${input.Name}` };
      case "SetTopicAttributes":
      case "Subscribe":
      case "ListTopics":
      case "ListQueues":
      case "PutPublicAccessBlock":
      case "PutBucketPolicy":
      case "PutBucketLifecycleConfiguration":
      case "SetQueueAttributes":
        return {};
      case "CreateQueue":
        world.queues.add(input.QueueName as string);
        return { QueueUrl: "https://sqs" };
      case "CreateBucket":
        world.buckets.add(input.Bucket as string);
        return {};
      case "GetQueueAttributes":
        return { Attributes: { QueueArn: "arn" } };
      // Removing a domain.
      case "ListReceiptRuleSets":
        return {
          RuleSets: [...(world.ruleSet ? [world.ruleSet] : []), ...world.inactiveSets.keys()].map((Name) => ({ Name })),
        };
      case "DescribeReceiptRuleSet": {
        const rules = rulesOf(input.RuleSetName as string);
        if (!rules) throw awsError("RuleSetDoesNotExistException", 400);
        return { Metadata: { Name: input.RuleSetName }, Rules: rules };
      }
      case "DeleteReceiptRule": {
        const set = input.RuleSetName as string;
        if (set === world.ruleSet) world.rules = world.rules.filter((rule) => rule.Name !== input.RuleName);
        else world.inactiveSets.set(set, (world.inactiveSets.get(set) ?? []).filter((rule) => rule.Name !== input.RuleName));
        return {};
      }
      case "DeleteConfigurationSet":
        if (!world.configurationSets.delete(input.ConfigurationSetName as string)) {
          throw awsError("NotFoundException", 404);
        }
        return {};
      case "DeleteTopic":
        // SNS: deleting a topic that isn't there succeeds.
        world.topics.delete(String(input.TopicArn).split(":").at(-1)!);
        return {};
      case "DeleteQueue":
        if (!world.queues.delete(String(input.QueueUrl).split("/").at(-1)!)) {
          throw awsError("AWS.SimpleQueueService.NonExistentQueue", 400);
        }
        return {};
      case "ListObjectsV2": {
        const files = world.objects.get(input.Bucket as string);
        if (!files) throw awsError("NoSuchBucket", 404);
        return {
          Contents: [...files].filter((key) => key.startsWith(input.Prefix as string)).map((Key) => ({ Key })),
          IsTruncated: false,
        };
      }
      case "DeleteObject":
        world.objects.get(input.Bucket as string)?.delete(input.Key as string);
        return {};
      case "DeleteEmailIdentity":
        if (!world.identity) throw awsError("NotFoundException", 404);
        world.identity = null;
        return {};
      default:
        throw new Error(`unexpected ${name}`);
    }
  };
  const client = { send: handler };
  const clients = Object.fromEntries(
    ["sesv2", "sending", "ses", "sns", "sqs", "s3", "sts"].map((key) => [key, client]),
  ) as unknown as SesClients;
  return { calls, world, clients };
}
