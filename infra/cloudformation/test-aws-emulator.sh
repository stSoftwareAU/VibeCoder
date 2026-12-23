#!/usr/bin/env bash
# test-aws-emulator.sh: deploy every CloudFormation template in this directory
# into the official AWS Emulator and assert what it built (Issue #5110). It
# replaces test-floci.sh, which Issue #5110 removes.
#
# Contract
#   * Reference command: infra/cloudformation/test-aws-emulator.sh, run by any
#     non-root account other than `vibe`. Outside the emulator it re-execs
#     itself as `aws-emulator-run --timeout 900 -- <this script>` (Issue #5109);
#     the helper starts a private emulator and its exit status flows through.
#   * Inside the emulator it refuses (exit 2) unless AWS_ENDPOINT_URL is
#     https://127.0.0.1:<port> and AWS_CA_BUNDLE is a readable file. It never
#     falls back to real AWS.
#   * It round-trips one SSM parameter (ParameterNotFound is the supported
#     negative case), deploys each template unchanged, with its own parameter
#     defaults, through create-stack --on-failure DO_NOTHING, and asserts that
#     every declared resource is CREATE_COMPLETE and has its material
#     properties. No resource is exempt. A template without a property check
#     fails the run, so status alone never passes a new template.
#   * An HTTP 501 or NotImplemented answer fails with
#     "UNSUPPORTED OPERATION: <op>: <cause>". Any other unexpected AWS failure
#     fails with its first cause line.
#   * Every stack is removed, and removal is asserted. An early exit still
#     attempts the stack delete without masking the original exit status.
#
# Exit: 0 every assertion passed; 1 an assertion or AWS call failed; 2 refused
# (endpoint is not a loopback emulator, or CA bundle missing); 4 aws-emulator-run
# or aws is missing.
#
# Australian English spelling throughout (behaviour, organisation).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_SELF="${SCRIPT_DIR}/${BASH_SOURCE[0]##*/}"
ENDPOINT_RE='^https://127\.0\.0\.1:[0-9]+$'
UNSUPPORTED_RE='(^|[^0-9])501([^0-9]|$)|NotImplemented|not implemented'
# The template's default UbuntuAmiId: Canonical's public SSM parameter.
UBUNTU_AMI_PARAM="/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"

WORK=""
STACK_NAME=""
STACK_DELETED=1
RUN_SUFFIX=""
RUN_OUT=""
PHYS=""
PASS_COUNT=0
EXERCISED=0
PROPERTY_CHECKED=" "
GONE_VPC=""
GONE_ROLE=""
GONE_INSTANCE=""

die() {
    local code="$1"
    shift
    echo "::error::$*" >&2
    exit "${code}"
}

pass() {
    PASS_COUNT=$((PASS_COUNT + 1))
    echo "PASS: $*"
}

# Records that the property checks of the current template cover logical id $1.
property_checked() {
    PROPERTY_CHECKED="${PROPERTY_CHECKED}$1 "
}

# --- Outside the emulator: re-exec under aws-emulator-run --------------------
if [[ -z "${AWS_EMULATOR_STATE_DIR:-}" ]]; then
    if ! command -v aws-emulator-run > /dev/null 2>&1; then
        die 4 "aws-emulator-run is not on PATH; install it (Issue #5109) so this script can start a private AWS Emulator"
    fi
    exec aws-emulator-run --timeout 900 -- "${SCRIPT_SELF}" "$@"
fi

# --- Inside the emulator: refuse anything that is not the loopback emulator --
if [[ ! "${AWS_ENDPOINT_URL:-}" =~ ${ENDPOINT_RE} ]]; then
    die 2 "refusing: AWS_ENDPOINT_URL must be https://127.0.0.1:<port>, got '${AWS_ENDPOINT_URL:-}'; this script never talks to real AWS"
fi
if [[ ! -f "${AWS_CA_BUNDLE:-}" || ! -r "${AWS_CA_BUNDLE:-}" ]]; then
    die 2 "refusing: AWS_CA_BUNDLE must name a readable CA file, got '${AWS_CA_BUNDLE:-}'"
fi
if ! command -v aws > /dev/null 2>&1; then
    die 4 "aws CLI not found on PATH; the AWS Emulator run needs it"
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/test-aws-emulator.XXXXXX")" ||
    die 1 "cannot create a work directory under ${TMPDIR:-/tmp}"

# shellcheck disable=SC2329 # invoked by the EXIT trap below
on_exit() {
    local rc=$?
    trap - EXIT
    if [[ "${STACK_DELETED}" -eq 0 && -n "${STACK_NAME}" ]]; then
        # Early exit: attempt the delete only. Its outcome must not mask rc.
        aws cloudformation delete-stack --stack-name "${STACK_NAME}" > /dev/null 2>&1 || true
    fi
    rm -rf "${WORK}"
    exit "${rc}"
}
trap on_exit EXIT

# --- AWS call helpers --------------------------------------------------------
# First non-blank line of a captured stderr file, or a placeholder.
cause_line() {
    local line
    line="$(grep -v '^[[:space:]]*$' "$1" | head -n 1 || true)"
    if [[ -z "${line}" ]]; then
        line="(no stderr output)"
    fi
    printf '%s' "${line}"
}

is_unsupported() {
    grep -Eq -- "${UNSUPPORTED_RE}" "$1"
}

# Runs `aws ARGS`, with OP as the label for any failure. On success RUN_OUT holds
# stdout. On failure the run stops: UNSUPPORTED OPERATION when the emulator
# answers 501 or NotImplemented, else the first cause line.
run_aws() {
    local op="$1"
    shift
    local errfile="${WORK}/last-stderr"
    local status=0
    RUN_OUT="$(aws "$@" 2> "${errfile}")" || status=$?
    if [[ ${status} -ne 0 ]]; then
        if is_unsupported "${errfile}"; then
            die 1 "UNSUPPORTED OPERATION: ${op}: $(cause_line "${errfile}")"
        fi
        die 1 "${op} failed (exit ${status}): $(cause_line "${errfile}")"
    fi
}

# Runs `aws ARGS`, which must fail with stderr containing EXPECT (fixed text).
expect_aws_error() {
    local op="$1"
    local expect="$2"
    shift 2
    local errfile="${WORK}/expect-stderr"
    local status=0
    aws "$@" > /dev/null 2> "${errfile}" || status=$?
    if [[ ${status} -eq 0 ]]; then
        die 1 "${op}: expected a failure containing '${expect}', but the call succeeded"
    fi
    if ! grep -qF -- "${expect}" "${errfile}"; then
        if is_unsupported "${errfile}"; then
            die 1 "UNSUPPORTED OPERATION: ${op}: $(cause_line "${errfile}")"
        fi
        die 1 "${op}: expected '${expect}', got: $(cause_line "${errfile}")"
    fi
    pass "${op}: ${expect} (as expected)"
}

assert_eq() {
    local label="$1"
    local expected="$2"
    local actual="$3"
    if [[ "${actual}" != "${expected}" ]]; then
        die 1 "${label}: expected '${expected}', got '${actual}'"
    fi
    pass "${label} = ${expected}"
}

random_suffix() {
    od -An -N6 -tx1 /dev/urandom | tr -d ' \n'
}

# Sets PHYS to the physical id of logical resource $2 in stack $1.
physical_id() {
    run_aws "describe-stack-resource ${2}" cloudformation describe-stack-resource \
        --stack-name "$1" --logical-resource-id "$2" \
        --query StackResourceDetail.PhysicalResourceId --output text
    PHYS="${RUN_OUT}"
}

# --- Templates ---------------------------------------------------------------
# SIMPLE-ON-PURPOSE: 2-space names, as in the retired test-floci.sh — upgrade when a template uses flow-style or anchors
# Prints the logical ids declared directly under Resources: of template $1.
template_resource_ids() {
    awk '
        /^Resources:[[:space:]]*$/ { inres = 1; next }
        inres && /^[^[:space:]#]/ { inres = 0 }
        !inres { next }
        /^  [A-Za-z0-9]+:[[:space:]]*$/ {
            id = $0
            sub(/^  /, "", id)
            sub(/:[[:space:]]*$/, "", id)
            print id
        }
    ' "$1"
}

# Sets RUN_OUT to field $2 of EC2 instance $1.
describe_host() {
    run_aws "ec2 describe-instances ($2)" ec2 describe-instances --instance-ids "$1" \
        --query "Reservations[0].Instances[0].$2" --output text
}

# --- Property checks (one function per template, keyed by file name) ---------
check_linux_verification_host() {
    local stack="$1"
    local vpc subnet rtb igw sg role profile egress expected_egress
    local host ami hop tokens
    physical_id "${stack}" VerificationVpc
    vpc="${PHYS}"
    run_aws "ec2 describe-vpcs" ec2 describe-vpcs --vpc-ids "${vpc}" \
        --query 'Vpcs[0].CidrBlock' --output text
    assert_eq "VerificationVpc CidrBlock" "10.42.0.0/16" "${RUN_OUT}"
    run_aws "ec2 describe-vpc-attribute" ec2 describe-vpc-attribute --vpc-id "${vpc}" \
        --attribute enableDnsHostnames --query 'EnableDnsHostnames.Value' --output text
    assert_eq "VerificationVpc enableDnsHostnames" "True" "${RUN_OUT}"

    physical_id "${stack}" PublicSubnet
    subnet="${PHYS}"
    run_aws "ec2 describe-subnets (CIDR)" ec2 describe-subnets --subnet-ids "${subnet}" \
        --query 'Subnets[0].CidrBlock' --output text
    assert_eq "PublicSubnet CidrBlock" "10.42.0.0/24" "${RUN_OUT}"
    run_aws "ec2 describe-subnets (VPC)" ec2 describe-subnets --subnet-ids "${subnet}" \
        --query 'Subnets[0].VpcId' --output text
    assert_eq "PublicSubnet VpcId" "${vpc}" "${RUN_OUT}"
    run_aws "ec2 describe-subnets (public IP)" ec2 describe-subnets --subnet-ids "${subnet}" \
        --query 'Subnets[0].MapPublicIpOnLaunch' --output text
    assert_eq "PublicSubnet MapPublicIpOnLaunch" "True" "${RUN_OUT}"

    physical_id "${stack}" InternetGateway
    igw="${PHYS}"
    # Covers the gateway's attachment too: VpcGatewayAttachment has no other
    # property of its own. The first attachment is the stack's VPC.
    run_aws "ec2 describe-internet-gateways" ec2 describe-internet-gateways \
        --internet-gateway-ids "${igw}" \
        --query 'InternetGateways[0].Attachments[0].[VpcId,State]' --output text
    read -r igw_vpc igw_state <<< "${RUN_OUT}" || true
    assert_eq "InternetGateway attachment VpcId" "${vpc}" "${igw_vpc:-}"
    assert_eq "VpcGatewayAttachment State" "available" "${igw_state:-}"

    physical_id "${stack}" PublicRouteTable
    rtb="${PHYS}"
    # The JMESPath filter uses backticks, which must not expand in bash.
    # shellcheck disable=SC2016
    run_aws "ec2 describe-route-tables (default route)" ec2 describe-route-tables \
        --route-table-ids "${rtb}" \
        --query 'RouteTables[0].Routes[?DestinationCidrBlock==`0.0.0.0/0`].GatewayId' --output text
    assert_eq "PublicRouteTable 0.0.0.0/0 target" "${igw}" "${RUN_OUT}"
    run_aws "ec2 describe-route-tables (subnet association)" ec2 describe-route-tables \
        --filters "Name=association.subnet-id,Values=${subnet}" \
        --query 'RouteTables[0].RouteTableId' --output text
    assert_eq "PublicSubnet associated route table" "${rtb}" "${RUN_OUT}"

    physical_id "${stack}" HostSecurityGroup
    sg="${PHYS}"
    run_aws "ec2 describe-security-groups (ingress)" ec2 describe-security-groups \
        --group-ids "${sg}" --query 'length(SecurityGroups[0].IpPermissions)' --output text
    assert_eq "HostSecurityGroup inbound rule count" "0" "${RUN_OUT}"
    run_aws "ec2 describe-security-groups (egress)" ec2 describe-security-groups \
        --group-ids "${sg}" \
        --query 'SecurityGroups[0].IpPermissionsEgress[].[IpProtocol,FromPort,ToPort,IpRanges[0].CidrIp]' \
        --output text
    egress="$(printf '%s\n' "${RUN_OUT}" | tr '\t' ' ' | LC_ALL=C sort)"
    expected_egress="$(printf '%s\n' \
        "tcp 443 443 0.0.0.0/0" "tcp 80 80 0.0.0.0/0" "udp 53 53 0.0.0.0/0" \
        "tcp 53 53 0.0.0.0/0" "udp 123 123 0.0.0.0/0" | LC_ALL=C sort)"
    assert_eq "HostSecurityGroup egress (protocol, ports, CIDR)" "${expected_egress}" "${egress}"

    physical_id "${stack}" HostRole
    role="${PHYS}"
    run_aws "iam get-role" iam get-role --role-name "${role}" \
        --query 'Role.AssumeRolePolicyDocument.Statement[0].Principal.Service' --output text
    assert_eq "HostRole trust principal" "ec2.amazonaws.com" "${RUN_OUT}"
    run_aws "iam list-attached-role-policies" iam list-attached-role-policies \
        --role-name "${role}" --query 'AttachedPolicies[].PolicyArn' --output text
    assert_eq "HostRole managed policy" "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore" "${RUN_OUT}"

    physical_id "${stack}" HostInstanceProfile
    profile="${PHYS}"
    run_aws "iam get-instance-profile" iam get-instance-profile \
        --instance-profile-name "${profile}" --query 'InstanceProfile.Roles[].RoleName' --output text
    assert_eq "HostInstanceProfile role" "${role}" "${RUN_OUT}"

    physical_id "${stack}" VerificationHost
    host="${PHYS}"
    run_aws "ssm get-parameter (Ubuntu AMI)" ssm get-parameter --name "${UBUNTU_AMI_PARAM}" \
        --query Parameter.Value --output text
    ami="${RUN_OUT}"
    describe_host "${host}" ImageId
    assert_eq "VerificationHost ImageId" "${ami}" "${RUN_OUT}"
    describe_host "${host}" InstanceType
    assert_eq "VerificationHost InstanceType" "t3.large" "${RUN_OUT}"
    describe_host "${host}" "MetadataOptions.[HttpTokens,HttpPutResponseHopLimit]"
    read -r tokens hop <<< "${RUN_OUT}" || true
    assert_eq "VerificationHost MetadataOptions HttpTokens" "required" "${tokens:-}"
    assert_eq "VerificationHost MetadataOptions HttpPutResponseHopLimit" "1" "${hop:-}"
    describe_host "${host}" SubnetId
    assert_eq "VerificationHost SubnetId" "${subnet}" "${RUN_OUT}"
    describe_host "${host}" "SecurityGroups[].GroupId"
    assert_eq "VerificationHost security groups" "${sg}" "${RUN_OUT}"
    describe_host "${host}" IamInstanceProfile.Arn
    assert_eq "VerificationHost instance profile" "${profile}" "${RUN_OUT##*/}"
    run_aws "ec2 describe-instance-attribute (shutdown behaviour)" ec2 describe-instance-attribute \
        --instance-id "${host}" --attribute instanceInitiatedShutdownBehavior \
        --query InstanceInitiatedShutdownBehavior.Value --output text
    assert_eq "VerificationHost InstanceInitiatedShutdownBehavior" "stop" "${RUN_OUT}"
    run_aws "ec2 describe-volumes" ec2 describe-volumes \
        --filters "Name=attachment.instance-id,Values=${host}" \
        --query 'Volumes[].[VolumeType,Size,Encrypted,Attachments[0].DeleteOnTermination]' --output text
    assert_eq "VerificationHost root volume (type, GiB, encrypted, deleted with host)" \
        "gp3 100 True True" "$(tr '\t' ' ' <<< "${RUN_OUT}")"

    # Every resource whose properties are asserted above.
    property_checked VerificationVpc
    property_checked PublicSubnet
    property_checked PublicRouteTable
    property_checked DefaultEgressRoute
    property_checked PublicSubnetRouteTableAssociation
    property_checked InternetGateway
    property_checked VpcGatewayAttachment
    property_checked HostSecurityGroup
    property_checked HostRole
    property_checked HostInstanceProfile
    property_checked VerificationHost

    GONE_VPC="${vpc}"
    GONE_ROLE="${role}"
    GONE_INSTANCE="${host}"
}

# --- The SSM round trip ------------------------------------------------------
check_ssm_round_trip() {
    local name="/vibe-coder-test/aws-emulator-5110-${RUN_SUFFIX}"
    local value="round-trip-${RUN_SUFFIX}"
    run_aws "ssm put-parameter" ssm put-parameter --name "${name}" --type String --value "${value}"
    run_aws "ssm get-parameter" ssm get-parameter --name "${name}" \
        --query Parameter.Value --output text
    assert_eq "SSM round trip value" "${value}" "${RUN_OUT}"
    run_aws "ssm delete-parameter" ssm delete-parameter --name "${name}"
    expect_aws_error "SSM get-parameter after delete" "ParameterNotFound" \
        ssm get-parameter --name "${name}"
}

# --- Deploy and assert one template ------------------------------------------
deploy_and_check() {
    local template="$1"
    local name="${template##*/}"
    local base="${name%.*}"
    local stack="vc5110-${base}-${RUN_SUFFIX}"
    local lid rtype rstatus rreason rows seen expected_id stack_status stack_reason
    local complete=0 complete_ids=" " checked_lid props=0
    echo "=== ${name} (stack ${stack}) ==="

    STACK_NAME="${stack}"
    STACK_DELETED=0
    run_aws "cloudformation create-stack ${name}" cloudformation create-stack \
        --stack-name "${stack}" --template-body "file://${template}" \
        --on-failure DO_NOTHING --capabilities CAPABILITY_IAM CAPABILITY_NAMED_IAM

    # The waiter's own failure names no resource, so the reads below decide.
    aws cloudformation wait stack-create-complete --stack-name "${stack}" > /dev/null 2>&1 || true
    run_aws "cloudformation describe-stacks ${stack}" cloudformation describe-stacks \
        --stack-name "${stack}" --query "Stacks[0].[StackStatus,StackStatusReason || 'none']" --output text
    stack_status="${RUN_OUT%%$'\t'*}"
    stack_reason="${RUN_OUT#*$'\t'}"
    run_aws "cloudformation describe-stack-resources ${stack}" cloudformation describe-stack-resources \
        --stack-name "${stack}" \
        --query "StackResources[].[LogicalResourceId,ResourceType,ResourceStatus,ResourceStatusReason || 'none']" \
        --output text
    rows="${RUN_OUT}"

    seen=" "
    while IFS=$'\t' read -r lid rtype rstatus rreason; do
        [[ -n "${lid}" ]] || continue
        seen="${seen}${lid} "
        if [[ "${rstatus}" != "CREATE_COMPLETE" ]]; then
            die 1 "${lid} (${rtype}) is ${rstatus}: ${rreason}"
        fi
        complete=$((complete + 1))
        complete_ids="${complete_ids}${lid} "
    done <<< "${rows}"

    while IFS= read -r expected_id; do
        [[ -n "${expected_id}" ]] || continue
        if [[ " ${seen} " != *" ${expected_id} "* ]]; then
            die 1 "${expected_id} is declared in ${name} but missing from stack ${stack}, which is ${stack_status}: ${stack_reason}"
        fi
    done <<< "$(template_resource_ids "${template}")"

    if [[ "${stack_status}" != "CREATE_COMPLETE" ]]; then
        die 1 "stack ${stack} is ${stack_status}, expected CREATE_COMPLETE: ${stack_reason}"
    fi
    pass "stack ${stack} ${stack_status}: ${complete} resources CREATE_COMPLETE"

    GONE_VPC=""
    GONE_ROLE=""
    GONE_INSTANCE=""
    PROPERTY_CHECKED=" "
    case "${name}" in
        linux-verification-host.yaml) check_linux_verification_host "${stack}" ;;
        *) die 1 "no property checks for ${name}; add them" ;;
    esac
    # Only resources with a property assertion count as "properties checked".
    for checked_lid in ${complete_ids}; do
        if [[ "${PROPERTY_CHECKED}" == *" ${checked_lid} "* ]]; then
            props=$((props + 1))
        fi
    done
    EXERCISED=$((EXERCISED + props))

    delete_stack_and_assert "${stack}"
}

# --- Cleanup -----------------------------------------------------------------
delete_stack_and_assert() {
    local stack="$1"
    run_aws "cloudformation delete-stack" cloudformation delete-stack --stack-name "${stack}"
    STACK_DELETED=1
    run_aws "cloudformation wait stack-delete-complete" cloudformation wait stack-delete-complete \
        --stack-name "${stack}"
    expect_aws_error "stack ${stack} removed" "ValidationError" \
        cloudformation describe-stacks --stack-name "${stack}"
    if [[ -n "${GONE_ROLE}" ]]; then
        expect_aws_error "role ${GONE_ROLE} removed" "NoSuchEntity" \
            iam get-role --role-name "${GONE_ROLE}"
    fi
    if [[ -n "${GONE_VPC}" ]]; then
        expect_aws_error "VPC ${GONE_VPC} removed" "InvalidVpcID.NotFound" \
            ec2 describe-vpcs --vpc-ids "${GONE_VPC}"
    fi
    if [[ -n "${GONE_INSTANCE}" ]]; then
        describe_host "${GONE_INSTANCE}" State.Name
        assert_eq "instance ${GONE_INSTANCE} after stack delete" "terminated" "${RUN_OUT}"
    fi
    STACK_NAME=""
}

# --- Main --------------------------------------------------------------------
templates=()
for candidate in "${SCRIPT_DIR}"/*.yaml "${SCRIPT_DIR}"/*.yml "${SCRIPT_DIR}"/*.json; do
    if [[ -f "${candidate}" ]]; then
        templates+=("${candidate}")
    fi
done
if [[ ${#templates[@]} -eq 0 ]]; then
    die 1 "No CloudFormation templates (*.yaml, *.yml, *.json) found in ${SCRIPT_DIR}"
fi
for template in "${templates[@]}"; do
    name="${template##*/}"
    case "${name}" in
        linux-verification-host.yaml) ;;
        *) die 1 "no property checks for ${name}; add them" ;;
    esac
done

RUN_SUFFIX="$(random_suffix)"
check_ssm_round_trip
for template in "${templates[@]}"; do
    deploy_and_check "${template}"
done
echo "all ${PASS_COUNT} assertions passed"
echo "exercised: ${EXERCISED} resources (properties checked)"
exit 0
