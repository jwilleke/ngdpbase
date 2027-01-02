# Policy-Based Access Control Administration Guide

## Overview

ngdpbase's Policy-Based Access Control (PBAC) system provides flexible, JSON-based access control policies that allow administrators to define sophisticated permission rules beyond traditional role-based access control.

### Key Features

- __JSON Schema Validation__: Ensures policy integrity and prevents configuration errors
- __Subject Matching__: Support for roles, scheduled jobs, signed-in users, and everyone
- __Conditions__: one XACML `condition` per policy (the plural `conditions` array is not enforced; see below)
- __Deny Overrides__: Any matching deny wins, whatever the order
- __Immediate Changes__: Saved policy changes take effect without a restart
- __Audit Integration__: Full logging of policy decisions

## Accessing Policy Management

### Seeing What Roles Can Do

1. Sign in to ngdpbase.
2. Open `/admin/roles` (Roles on the admin dashboard, `/admin`). This page is read-only. Its __Security Policy Summary__ shows which permissions each role has, and a separate table shows what scheduled jobs can do and which policies grant or refuse it.

To see the policies themselves, open `/admin/configuration#config-ngdpbase.access.policies`. The __Current Configuration__ tab shows `ngdpbase.access.policies` with the shipped policies, those from enabled add-ons, and the site's own changes combined.

### Editing Policies

Edit policies in the configuration admin, `/admin/configuration` (Configuration on the admin dashboard). Saving requires the `config-manage` permission and may ask you to sign in again.

1. Open `/admin/configuration`.
2. If you already have a custom policy list, open the __Custom Overrides__ tab, edit the JSON list for `ngdpbase.access.policies`, and click __Save__. Keep the entries in that list that you still want.
3. If you do not, open the __Add Property__ tab. Enter `ngdpbase.access.policies` as the __Property Name__ and a JSON list containing your policies as the __Property Value__, then click __Add Property__.
4. Check the saved result on the __Current Configuration__ tab, then check `/admin/roles`.

Saved changes go into ConfigurationManager's custom layer, `app-custom-config.json`, and take effect at once, without a restart. Each change is recorded as `config-change` in the audit log (`/admin/audit`).

A custom policy replaces the shipped or add-on policy with the same `id`; a policy with a new `id` is added. Shipped policies that your custom list does not name stay in force. Add-ons can also supply policies when they are enabled.

Do not save an empty list (`[]`), and do not turn off `ngdpbase.access.policies.enabled`. Either one removes the policies in force.

There is no separate policy management screen or policy REST API in ngdpbase. Policies are read from configuration by `PolicyDecisionPoint`.

## Understanding Policy Components

### Policy Structure

This guide describes how to manage policies. The full description of the policy format is in [Access policies](../access-policies.md#a-policy-as-the-code-reads-it-today).

```json
{
  "id": "unique-policy-identifier",
  "name": "Human-readable policy name",
  "description": "Detailed description of the policy",
  "effect": "allow",
  "subjects": [{ "type": "role", "value": "reader" }],
  "resources": [{ "type": "page", "pattern": "*" }],
  "actions": ["page-read"],
  "enabled": true
}
```

Every saved policy needs `id`, `name`, `effect`, `subjects`, `resources` and `actions`. The `effect` is `allow` or `deny`. `description`, `enabled`, `condition` and `metadata` are optional.

### Subjects (Who)

Subjects define who the policy applies to. Supported types:

- __role__: Users with a specific role (`{ "type": "role", "value": "editor" }`). Visitors who are not signed in have the `anonymous` role.
- __job__: A scheduled job that holds its own permissions (`{ "type": "job", "value": "<job id>" }`).
- __authenticated__: Any signed-in user (`{ "type": "authenticated" }`).
- __anyone__: Every caller (`{ "type": "anyone" }`). Use this with care.

### Resources (What)

Resources define what the policy applies to. Each has a `type` and a `pattern`:

- __page__: Wiki pages by name (`{ "type": "page", "pattern": "Admin*" }`).
- __system-category__: Pages in a system category (`{ "type": "system-category", "pattern": "general" }`).
- __vault__: Pages or files in a vault, by vault id.
- __shared-folder__: A shared folder (`{ "type": "shared-folder", "pattern": "shared/<name>" }`).

### Actions (How)

Actions are permission names such as `page-read`, `page-edit`, `page-create`, `page-delete`, `asset-upload` and `asset-read`. See the full list under Permissions (`/admin/permissions`) or in `ngdpbase.permissions.definitions`. `*` means every permission.

Grant `page-edit`, `page-delete` and `page-rename` on `system-category` resources, not on `page`.

### Conditions (When)

A policy can have one optional `condition`. See [Conditions in Access policies](../access-policies.md#conditions) for the syntax.

> __The plural `conditions` array is not enforced__ ([#2334](https://github.com/jwilleke/ngdpbase/issues/2334)): nothing reads it, so a rule written there limits no access. It is reported at start-up and on save, not refused. Use the single `condition`. There is no equivalent for the older `time-range`, `ip-range` and `session-attribute` entries, although a condition can use the site's `is-business-hours` schedule.

## Creating Policies

1. Write the policy as JSON with a new, unique `id`.
2. Add it to the JSON list you save for `ngdpbase.access.policies` in `/admin/configuration`, as described under [Editing Policies](#editing-policies).
3. Save. If the policy is not valid, nothing is saved and the message says what to fix.

For example, this policy allows editors to edit general pages only during business hours:

```json
{
  "id": "business-hours-edit",
  "name": "Business Hours Edit Access",
  "description": "Allow editing only during business hours",
  "effect": "allow",
  "subjects": [
    {
      "type": "role",
      "value": "editor"
    }
  ],
  "resources": [
    {
      "type": "system-category",
      "pattern": "general"
    }
  ],
  "actions": [
    "page-edit"
  ],
  "condition": {
    "boolean-equal": [
      {
        "attributeid": "environment:is-business-hours",
        "datatype": "boolean"
      },
      {
        "value": true,
        "datatype": "boolean"
      }
    ]
  }
}
```

Another policy may already allow editing. An allow cannot take access away; to restrict existing access, use a deny policy as in the examples below.

## Common Policy Examples

### 1. Role-Based Access

__Allow readers to read all pages:__

```json
{
  "id": "reader-read-pages",
  "name": "Reader Page Access",
  "effect": "allow",
  "subjects": [
    {
      "type": "role",
      "value": "reader"
    }
  ],
  "resources": [
    {
      "type": "page",
      "pattern": "*"
    }
  ],
  "actions": [
    "page-read"
  ]
}
```

### 2. Time-Based Restrictions

__Stop administrators from editing or deleting pages outside business hours:__

```json
{
  "id": "admin-business-hours",
  "name": "Admin Business Hours Only",
  "effect": "deny",
  "subjects": [
    {
      "type": "role",
      "value": "admin"
    }
  ],
  "resources": [
    {
      "type": "page",
      "pattern": "*"
    }
  ],
  "actions": [
    "page-edit",
    "page-delete"
  ],
  "condition": {
    "boolean-equal": [
      {
        "attributeid": "environment:is-business-hours",
        "datatype": "boolean"
      },
      {
        "value": false,
        "datatype": "boolean"
      }
    ]
  }
}
```

### 3. Restricting Anonymous Visitors

__Stop visitors who are not signed in from reading pages whose names start with Confidential:__

```json
{
  "id": "confidential-pages-no-anonymous",
  "name": "Confidential Pages Need Sign-in",
  "effect": "deny",
  "subjects": [
    {
      "type": "role",
      "value": "anonymous"
    }
  ],
  "resources": [
    {
      "type": "page",
      "pattern": "Confidential*"
    }
  ],
  "actions": [
    "page-read"
  ]
}
```

### 4. Category-Based Access

__Allow contributors to edit general pages:__

```json
{
  "id": "contributor-general-edit",
  "name": "Contributor Access to General Pages",
  "effect": "allow",
  "subjects": [
    {
      "type": "role",
      "value": "contributor"
    }
  ],
  "resources": [
    {
      "type": "system-category",
      "pattern": "general"
    }
  ],
  "actions": [
    "page-edit"
  ]
}
```

### 5. Temporary Access

__Allow a role named `emergency` to read all pages (this only applies while no deny policy matches). Set `"enabled": false` when the access is no longer needed:__

```json
{
  "id": "emergency-access",
  "name": "Emergency Read Access",
  "effect": "allow",
  "subjects": [
    {
      "type": "role",
      "value": "emergency"
    }
  ],
  "resources": [
    {
      "type": "page",
      "pattern": "*"
    }
  ],
  "actions": [
    "page-read"
  ],
  "enabled": true
}
```

## Deny Overrides

### How Policies Combine

Policies are combined with the XACML `deny-overrides` rule:

- Any matching deny wins
- With no matching deny, any matching allow permits
- If nothing matches, access is refused
- Order does not matter, and there is no priority. A leftover `priority` in a site's configuration is removed from the site's file at start-up (a copy of the file is kept first) and listed in Admin → needs attention

### Letting Someone Through a Deny

An allow cannot override a deny. To let someone through, narrow the deny's subjects, resources, actions or condition so it no longer matches them.

## Managing Existing Policies

### Viewing Policies

- Open `/admin/roles` to see the permissions each role and scheduled job has.
- Open `/admin/configuration#config-ngdpbase.access.policies` to see the policies in force as JSON.
- In `/admin/configuration`, __Custom Overrides__ shows only the site's own policy entries, and __Default Values__ shows the shipped policies (read-only).

### Editing Policies

1. Open `/admin/configuration`.
2. If the policy is already in the __Custom Overrides__ list for `ngdpbase.access.policies`, change it there and click __Save__.
3. Otherwise, copy the policy from the __Current Configuration__ tab into the custom list, keeping its `id`, and make your changes. The whole custom entry replaces the shipped or add-on entry, so include every field you want to keep.
4. Save, and fix any errors or warnings shown.

### Turning Off or Deleting Policies

- __Turn off a policy:__ Set `"enabled": false` on a copy of the whole policy in your custom list and save. This works for shipped, add-on and custom policies.
- __Delete a policy you added yourself:__ Remove that policy from your custom list and save the rest of the list.
- Removing a shipped or add-on policy from your custom list does not delete it. The shipped or add-on version comes back into force. Turn it off instead.

If the policy you want to delete is the only one in your custom list, turn it off with `"enabled": false`. Do not save an empty list.

### Policy Validation

When you save `ngdpbase.access.policies`, the configuration admin checks:

- __Schema Compliance__: Required fields and the types of subjects and resources
- __Actions__: Each action is a defined permission, or `*`
- __Conditions__: The `condition` uses supported functions and declared attributes

If any of these fail, the policies are not saved and the message names the problems. These checks on save do not look for overlapping allow and deny policies.

## Monitoring and Auditing

### Audit Logs

Changes to policies are recorded as `config-change`. Review them at `/admin/audit`. Access decisions are also recorded there, according to each permission's audit settings.

### Performance Monitoring

`PolicyDecisionPoint` reads the policies from configuration when it makes a decision and does not keep a copy between decisions.

## Troubleshooting

### Common Issues

#### Policy Not Taking Effect

__Symptoms__: Expected access behavior not occurring

__Solutions__:

1. Look for a matching deny policy (a deny wins whatever the order)
2. Check `ngdpbase.access.policies` on the __Current Configuration__ tab of `/admin/configuration` to confirm your change was saved
3. Check that the policy is not turned off with `"enabled": false`
4. Verify subject, resource and action matching
5. Review the `condition`; the older plural `conditions` array is ignored

#### Unexpected Access Denied

__Symptoms__: Users can't access resources they should

__Solutions__:

1. Look for a matching deny policy
2. Check condition evaluation
3. Verify user roles and check `/admin/roles`
4. Review the audit log at `/admin/audit` for decision details

#### Validation Errors

__Symptoms__: Policies can't be saved due to validation errors

__Solutions__:

1. Review the error messages carefully
2. Check JSON syntax, and make sure the value is a list of policies
3. Verify required fields are present
4. Compare the policy with [Access policies](../access-policies.md#a-policy-as-the-code-reads-it-today)

### Testing Policies

Try policy changes on a test site before applying them to a site people use. After saving, check `/admin/roles` and try the action as a user with the affected role. The audit log at `/admin/audit` shows recorded decisions.

## Best Practices

### Policy Design

1. __Start Simple__: Begin with basic role-based policies
2. __Use Descriptive Names__: Clear, searchable policy names
3. __Document Everything__: Detailed descriptions and comments
4. __Test Thoroughly__: Validate policies in staging environment
5. __Plan for Growth__: Design for future requirements

### Security Considerations

1. __Defense in Depth__: Multiple layers of access control
2. __Least Privilege__: Grant minimum required access
3. __Regular Reviews__: Audit policies periodically
4. __Emergency Access__: Plan for override scenarios
5. __Monitoring__: Log and monitor all access decisions

### Performance Optimization

1. __Efficient Patterns__: Use specific patterns over wildcards
2. __Minimize Conditions__: Only add necessary conditions
3. __Cache-Friendly__: Design for cache effectiveness
4. __Regular Cleanup__: Remove obsolete policies

### Maintenance

1. __Version Control__: Track policy changes
2. __Backup Regularly__: Maintain policy backups
3. __Change Management__: Document policy modifications
4. __User Communication__: Notify users of policy changes

## Advanced Topics

### Custom Conditions

You can declare additional attributes for a `condition` to read. See [Access policies](../access-policies.md#conditions). The older `conditions` array is not enforced.

### Policy Templates

You can write reusable policy templates for common scenarios and copy them into your policy list when needed:

- __Read-Only Access__: Basic viewing permissions
- __Contributor Access__: View and edit permissions
- __Moderator Access__: Contributor and delete permissions
- __Admin Access__: Full permissions

## Support and Resources

### Getting Help

1. __Documentation__: This guide and inline help
2. __Logs__: Check application logs for errors
3. __Audit Trail__: Review access decision logs
4. __Community__: Check for similar issues/solutions

### Configuration Files

Key configuration files:

- `config/app-default-config.json`: Shipped policies (key: `ngdpbase.access.policies`)
- `app-custom-config.json`: The site's own policies and overrides, written by the configuration admin. Edit these through `/admin/configuration`.
- `config/default-config.json` in each add-on: Policies supplied by that add-on when it is enabled
- `src/managers/PolicyValidator.ts`: The schema used to validate policies
- ~~`config/access-policies.json`~~: __DEPRECATED__ - Policies are now in app-default-config.json

---

*This guide covers ngdpbase Policy-Based Access Control version 1.0. For the latest updates and additional features, check the official documentation.*
