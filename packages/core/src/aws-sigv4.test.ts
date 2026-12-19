import { describe, expect, it } from "vitest";
import {
  FlamingoError,
  classifyAwsServiceHost,
  isAllowedAwsOidcHost,
  isAwsServiceEndpointHost,
  validateAwsServiceHost as validateAwsServiceHostFromProtocol,
} from "@flamingo/protocol";
import {
  assumeRoleWithWebIdentity,
  awsUriEncode,
  buildAwsOidcTrustPolicy,
  getAwsCallerIdentity,
  parseAwsIamRoleArn,
  parseStsErrorXml,
  signAwsRequest,
  validateAwsServiceHost,
} from "./aws-sigv4.ts";

describe("AWS SigV4 pure Web Crypto signer", () => {
  // Official AWS General Reference SigV4 example: GET IAM ListUsers
  // https://docs.aws.amazon.com/general/latest/gr/sigv4-signed-request-examples.html
  it("matches the official AWS IAM GET ListUsers SigV4 test vector", async () => {
    const signed = await signAwsRequest({
      method: "GET",
      url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      service: "iam",
      region: "us-east-1",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      date: new Date("2015-08-30T12:36:00Z"),
      includeContentSha256Header: false,
    });

    expect(signed.amzDate).toBe("20150830T123600Z");
    expect(signed.credentialScope).toBe("20150830/us-east-1/iam/aws4_request");
    expect(signed.signedHeaders).toBe("content-type;host;x-amz-date");
    expect(signed.payloadHash).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(signed.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, " +
        "SignedHeaders=content-type;host;x-amz-date, " +
        "Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
    );
    expect(signed.headers.get("authorization")).toBe(signed.authorization);
    expect(signed.headers.get("x-amz-date")).toBe("20150830T123600Z");
  });

  // Official AWS SigV4 Test Suite: get-vanilla
  it("matches the official AWS SigV4 test suite vector (get-vanilla)", async () => {
    const signed = await signAwsRequest({
      method: "GET",
      url: "https://example.amazonaws.com/",
      service: "service",
      region: "us-east-1",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      date: new Date("2015-08-30T12:36:00Z"),
      includeContentSha256Header: false,
    });

    expect(signed.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, " +
        "SignedHeaders=host;x-amz-date, " +
        "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });

  // Non-S3 URI double-encoding: /%E1%88%B4 -> canonical URI /%25E1%2588%25B4
  it("double-encodes non-S3 URI segments (UTF-8 and spaces) while S3 single-encodes", async () => {
    const nonS3Utf8 = await signAwsRequest({
      method: "GET",
      url: "https://example.amazonaws.com/%E1%88%B4",
      service: "service",
      region: "us-east-1",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      date: new Date("2015-08-30T12:36:00Z"),
      includeContentSha256Header: false,
    });

    expect(nonS3Utf8.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, " +
        "SignedHeaders=host;x-amz-date, " +
        "Signature=697b34846207a3f72246f99d74ae1ee4fe54f44bb06730c58a0d339eb079596d",
    );

    const nonS3Space = await signAwsRequest({
      method: "GET",
      url: "https://example.amazonaws.com/example%20space",
      service: "service",
      region: "us-east-1",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      date: new Date("2015-08-30T12:36:00Z"),
      includeContentSha256Header: false,
    });

    expect(nonS3Space.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, " +
        "SignedHeaders=host;x-amz-date, " +
        "Signature=b8264fba9686b962db2903b8d11247a95d40becf65125028b7cf972abe46a397",
    );

    // Non-S3 normalizes repeated slashes (`//` -> `/`) and dot segments; S3 preserves them verbatim.
    const collapsed = await signAwsRequest({
      method: "GET",
      url: "https://example.amazonaws.com//",
      service: "service",
      region: "us-east-1",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      date: new Date("2015-08-30T12:36:00Z"),
      includeContentSha256Header: false,
    });
    expect(collapsed.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, " +
        "SignedHeaders=host;x-amz-date, " +
        "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });

  // Non-S3 raw reserved characters (such as `:` in Lambda function qualifiers and ARNs)
  // are sent unencoded on the wire by URL/fetch and must encode ONCE (`%3A`), while
  // explicitly percent-encoded `%3A` bytes encode once more (`%253A`).
  it("single-encodes raw reserved ':' in Lambda qualifier and ARN paths while double-encoding '%3A'", async () => {
    const creds = {
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    };
    const date = new Date("2026-12-18T07:00:00Z");
    const body = JSON.stringify({ hello: "world" });

    // Raw ':' in qualified Lambda function path -> canonical URI uses %3A
    const qualifiedFn = await signAwsRequest({
      method: "POST",
      url: "https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/my-fn:prod/invocations",
      body,
      service: "lambda",
      region: "us-east-1",
      credentials: creds,
      date,
    });
    expect(qualifiedFn.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261218/us-east-1/lambda/aws4_request, " +
        "SignedHeaders=host;x-amz-content-sha256;x-amz-date, " +
        "Signature=d035833bce239d0d75d3f5b3ed2d488d84a01a6af83b918b55d0b01b5b047439",
    );

    // Explicitly percent-encoded '%3A' on the wire -> canonical URI uses %253A
    const preEncodedFn = await signAwsRequest({
      method: "POST",
      url: "https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/my-fn%3Aprod/invocations",
      body,
      service: "lambda",
      region: "us-east-1",
      credentials: creds,
      date,
    });
    expect(preEncodedFn.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261218/us-east-1/lambda/aws4_request, " +
        "SignedHeaders=host;x-amz-content-sha256;x-amz-date, " +
        "Signature=222127a559b97b3840ae52241a05edd2848ae9f0f8327eb361bc5606f1a5858f",
    );

    // Full Lambda function ARN path containing multiple raw ':' characters -> each encodes to %3A
    const arnPath = await signAwsRequest({
      method: "POST",
      url: "https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:my-fn:prod/invocations",
      body,
      service: "lambda",
      region: "us-east-1",
      credentials: creds,
      date,
    });
    expect(arnPath.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261218/us-east-1/lambda/aws4_request, " +
        "SignedHeaders=host;x-amz-content-sha256;x-amz-date, " +
        "Signature=35e4bffeaea7948937cb092034c65fc49d75ef9acad8b59fada8e179f54ea3bf",
    );
  });

  // Duplicate query keys sorted by value & header whitespace trimming
  it("sorts duplicate query keys by value and collapses header whitespace", async () => {
    const a = await signAwsRequest({
      method: "GET",
      url: "https://example.amazonaws.com/?Param1=value2&Param1=value1",
      headers: { "X-Test": "   foo    bar\tbaz   " },
      service: "service",
      region: "us-east-1",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      date: new Date("2015-08-30T12:36:00Z"),
      includeContentSha256Header: false,
    });
    const b = await signAwsRequest({
      method: "GET",
      url: "https://example.amazonaws.com/?Param1=value1&Param1=value2",
      headers: { "x-test": "foo bar baz" },
      service: "service",
      region: "us-east-1",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      date: new Date("2015-08-30T12:36:00Z"),
      includeContentSha256Header: false,
    });
    expect(a.authorization).toBe(b.authorization);
  });

  // Official AWS SigV4 Test Suite: get-vanilla-query-order-key-case & value sorting
  it("sorts canonical query parameters by key then value (get-vanilla-query-order-key-case)", async () => {
    const signed = await signAwsRequest({
      method: "GET",
      url: "https://example.amazonaws.com/?Param2=value2&Param1=value1",
      service: "service",
      region: "us-east-1",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      date: new Date("2015-08-30T12:36:00Z"),
      includeContentSha256Header: false,
    });

    expect(signed.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, " +
        "SignedHeaders=host;x-amz-date, " +
        "Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500",
    );
  });

  // Official AWS S3 SigV4 documentation vectors (single-encoded URI + x-amz-content-sha256)
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
  describe("official Amazon S3 SigV4 test vectors", () => {
    const s3Creds = {
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    };
    const s3Date = new Date("2013-05-24T00:00:00Z");

    it("matches S3 Example 1: GET /test.txt with Range header", async () => {
      const signed = await signAwsRequest({
        method: "GET",
        url: "https://examplebucket.s3.amazonaws.com/test.txt",
        headers: { Range: "bytes=0-9" },
        service: "s3",
        region: "us-east-1",
        credentials: s3Creds,
        date: s3Date,
      });

      expect(signed.signedHeaders).toBe("host;range;x-amz-content-sha256;x-amz-date");
      expect(signed.authorization).toBe(
        "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
          "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
          "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
      );
    });

    it("matches S3 Example 2: PUT /test$file.text with body and single-encoded URI", async () => {
      const signed = await signAwsRequest({
        method: "PUT",
        url: "https://examplebucket.s3.amazonaws.com/test$file.text",
        headers: {
          Date: "Fri, 24 May 2013 00:00:00 GMT",
          "x-amz-storage-class": "REDUCED_REDUNDANCY",
        },
        body: "Welcome to Amazon S3.",
        service: "s3",
        region: "us-east-1",
        credentials: s3Creds,
        date: s3Date,
      });

      expect(signed.payloadHash).toBe(
        "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072",
      );
      expect(signed.signedHeaders).toBe("date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class");
      expect(signed.authorization).toBe(
        "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
          "SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, " +
          "Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
      );
    });

    it("matches S3 Example 3: GET /?lifecycle (valueless query parameter)", async () => {
      const signed = await signAwsRequest({
        method: "GET",
        url: "https://examplebucket.s3.amazonaws.com/?lifecycle",
        service: "s3",
        region: "us-east-1",
        credentials: s3Creds,
        date: s3Date,
      });

      expect(signed.authorization).toBe(
        "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
          "SignedHeaders=host;x-amz-content-sha256;x-amz-date, " +
          "Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
      );
    });

    it("matches S3 Example 4: GET /?max-keys=2&prefix=J", async () => {
      const signed = await signAwsRequest({
        method: "GET",
        url: "https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J",
        service: "s3",
        region: "us-east-1",
        credentials: s3Creds,
        date: s3Date,
      });

      expect(signed.authorization).toBe(
        "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
          "SignedHeaders=host;x-amz-content-sha256;x-amz-date, " +
          "Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
      );
    });
  });

  it("includes x-amz-security-token, supports UNSIGNED-PAYLOAD, trims headers, and never mutates caller Headers", async () => {
    const callerHeaders = new Headers({
      "X-Custom-Header": "  hello   world  ",
    });

    const signed = await signAwsRequest({
      method: "put",
      url: "https://my-bucket.s3.eu-west-1.amazonaws.com/dir/file.bin",
      headers: callerHeaders,
      body: new Uint8Array([1, 2, 3, 4]),
      service: "s3",
      region: "eu-west-1",
      credentials: {
        accessKeyId: "ASIAEXAMPLE123456789",
        secretAccessKey: "secret-key-example",
        sessionToken: "IQoJb3JpZ2luX2VjEEXAMPLETOKEN==",
      },
      date: new Date("2026-12-18T07:00:00Z"),
      unsignedPayload: true,
    });

    // Caller Headers remain untouched
    expect(callerHeaders.has("authorization")).toBe(false);
    expect(callerHeaders.has("x-amz-date")).toBe(false);
    expect(callerHeaders.has("x-amz-security-token")).toBe(false);

    // Output headers carry all SigV4 headers
    expect(signed.payloadHash).toBe("UNSIGNED-PAYLOAD");
    expect(signed.headers.get("x-amz-content-sha256")).toBe("UNSIGNED-PAYLOAD");
    expect(signed.headers.get("x-amz-security-token")).toBe("IQoJb3JpZ2luX2VjEEXAMPLETOKEN==");
    expect(signed.signedHeaders).toBe(
      "host;x-amz-content-sha256;x-amz-date;x-amz-security-token;x-custom-header",
    );
    expect(signed.authorization).toContain(
      "Credential=ASIAEXAMPLE123456789/20261218/eu-west-1/s3/aws4_request",
    );
  });

  it("RFC 3986 encodes special characters (! ' ( ) * and UTF-8)", () => {
    expect(awsUriEncode("a-z_A.Z~09")).toBe("a-z_A.Z~09");
    expect(awsUriEncode("!'()* /")).toBe("%21%27%28%29%2A%20%2F");
    expect(awsUriEncode("a/b", false)).toBe("a/b");
  });
});

describe("STS AssumeRoleWithWebIdentity and GetCallerIdentity", () => {
  const validRoleArn = "arn:aws:iam::123456789012:role/service-role/flamingo-reader";

  it("parses valid IAM role ARNs across partitions and rejects malformed ones", () => {
    expect(parseAwsIamRoleArn(validRoleArn)).toEqual({
      partition: "aws",
      accountId: "123456789012",
      rolePathAndName: "service-role/flamingo-reader",
      roleName: "flamingo-reader",
    });
    expect(parseAwsIamRoleArn("arn:aws-us-gov:iam::999888777666:role/gov-role")).toEqual({
      partition: "aws-us-gov",
      accountId: "999888777666",
      rolePathAndName: "gov-role",
      roleName: "gov-role",
    });
    expect(parseAwsIamRoleArn("arn:aws-cn:iam::111222333444:role/cn-role")?.partition).toBe("aws-cn");

    expect(parseAwsIamRoleArn("arn:aws:iam::12345:role/short-account")).toBeNull();
    expect(parseAwsIamRoleArn("arn:aws:iam::123456789012:user/not-a-role")).toBeNull();
    expect(parseAwsIamRoleArn("arn:aws:iam::123456789012:role/trailing/")).toBeNull();
    expect(parseAwsIamRoleArn("arn:aws:iam::123456789012:role/double//slash")).toBeNull();
    expect(parseAwsIamRoleArn("not-an-arn")).toBeNull();
  });

  it("exchanges an OIDC JWT at the regional STS endpoint and parses XML Credentials", async () => {
    let capturedUrl = "";
    let capturedBody = "";
    let capturedContentType = "";

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = String(init?.body ?? "");
      capturedContentType = new Headers(init?.headers).get("content-type") ?? "";
      return new Response(
        `<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
          <AssumeRoleWithWebIdentityResult>
            <AssumedRoleUser>
              <Arn>arn:aws:sts::123456789012:assumed-role/flamingo-reader/flamingo-conn-1</Arn>
              <AssumedRoleId>AROAEXAMPLE123:flamingo-conn-1</AssumedRoleId>
            </AssumedRoleUser>
            <Credentials>
              <AccessKeyId>ASIAIOSFODNN7EXAMPLE</AccessKeyId>
              <SecretAccessKey>wJalrXUtnFEMI/K7MDENG/bPxRfiCY&amp;EXAMPLEKEY</SecretAccessKey>
              <SessionToken>FwoGZXIvYXdzEBYaDExampleToken==</SessionToken>
              <Expiration>2026-12-18T07:15:00Z</Expiration>
            </Credentials>
          </AssumeRoleWithWebIdentityResult>
        </AssumeRoleWithWebIdentityResponse>`,
        { status: 200, headers: { "Content-Type": "text/xml" } },
      );
    };

    const creds = await assumeRoleWithWebIdentity({
      roleArn: validRoleArn,
      region: "eu-central-1",
      webIdentityToken: "eyJhbGciOiJSUzI1NiJ9.payload.sig",
      roleSessionName: "flamingo-conn-1",
      durationSeconds: 1800,
      fetch: mockFetch,
    });

    expect(capturedUrl).toBe("https://sts.eu-central-1.amazonaws.com/");
    expect(capturedContentType).toContain("application/x-www-form-urlencoded");
    const params = new URLSearchParams(capturedBody);
    expect(params.get("Action")).toBe("AssumeRoleWithWebIdentity");
    expect(params.get("Version")).toBe("2011-06-15");
    expect(params.get("RoleArn")).toBe(validRoleArn);
    expect(params.get("RoleSessionName")).toBe("flamingo-conn-1");
    expect(params.get("WebIdentityToken")).toBe("eyJhbGciOiJSUzI1NiJ9.payload.sig");
    expect(params.get("DurationSeconds")).toBe("1800");

    expect(creds).toEqual({
      accessKeyId: "ASIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCY&EXAMPLEKEY",
      sessionToken: "FwoGZXIvYXdzEBYaDExampleToken==",
      expiration: "2026-12-18T07:15:00Z",
      expiresAtMs: Date.parse("2026-12-18T07:15:00Z"),
      assumedRoleArn: "arn:aws:sts::123456789012:assumed-role/flamingo-reader/flamingo-conn-1",
      assumedRoleId: "AROAEXAMPLE123:flamingo-conn-1",
    });
  });

  it("uses amazonaws.com.cn for aws-cn roles and rejects partition mismatches", async () => {
    let capturedUrl = "";
    const mockFetch: typeof fetch = async (input) => {
      capturedUrl = String(input);
      return new Response(
        `<AssumeRoleWithWebIdentityResponse>
          <AssumeRoleWithWebIdentityResult>
            <Credentials>
              <AccessKeyId>ASIA123</AccessKeyId>
              <SecretAccessKey>sec</SecretAccessKey>
              <SessionToken>tok</SessionToken>
              <Expiration>2026-12-18T07:15:00Z</Expiration>
            </Credentials>
          </AssumeRoleWithWebIdentityResult>
        </AssumeRoleWithWebIdentityResponse>`,
        { status: 200 },
      );
    };

    await assumeRoleWithWebIdentity({
      roleArn: "arn:aws-cn:iam::123456789012:role/cn-reader",
      region: "cn-north-1",
      webIdentityToken: "header.payload.sig",
      fetch: mockFetch,
    });
    expect(capturedUrl).toBe("https://sts.cn-north-1.amazonaws.com.cn/");

    await expect(
      assumeRoleWithWebIdentity({
        roleArn: "arn:aws-cn:iam::123456789012:role/cn-reader",
        region: "us-east-1",
        webIdentityToken: "header.payload.sig",
        fetch: mockFetch,
      }),
    ).rejects.toMatchObject({ code: "INVALID_QUERY" });
  });

  it("maps STS XML auth rejections to non-retryable UNAUTHENTICATED and transient errors to retryable UPSTREAM_UNAVAILABLE", async () => {
    const authErrorXml = `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
      <Error>
        <Type>Sender</Type>
        <Code>InvalidIdentityToken</Code>
        <Message>Incorrect token audience &amp; subject</Message>
      </Error>
      <RequestId>req-abc-123</RequestId>
    </ErrorResponse>`;

    expect(parseStsErrorXml(authErrorXml)).toEqual({
      type: "Sender",
      code: "InvalidIdentityToken",
      message: "Incorrect token audience & subject",
      requestId: "req-abc-123",
    });

    try {
      await assumeRoleWithWebIdentity({
        roleArn: validRoleArn,
        region: "us-east-1",
        webIdentityToken: "header.payload.sig",
        fetch: async () => new Response(authErrorXml, { status: 400 }),
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FlamingoError);
      const fe = err as FlamingoError;
      expect(fe.code).toBe("UNAUTHENTICATED");
      expect(fe.retryable).toBe(false);
      expect(fe.details).toMatchObject({
        awsCode: "InvalidIdentityToken",
        awsMessage: "Incorrect token audience & subject",
        requestId: "req-abc-123",
      });
    }

    const transientXml = `<ErrorResponse>
      <Error>
        <Type>Receiver</Type>
        <Code>IDPCommunicationError</Code>
        <Message>Could not reach JWKS</Message>
      </Error>
      <RequestId>req-503</RequestId>
    </ErrorResponse>`;

    try {
      await assumeRoleWithWebIdentity({
        roleArn: validRoleArn,
        region: "us-east-1",
        webIdentityToken: "header.payload.sig",
        fetch: async () => new Response(transientXml, { status: 400 }),
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FlamingoError);
      const fe = err as FlamingoError;
      expect(fe.code).toBe("UPSTREAM_UNAVAILABLE");
      expect(fe.retryable).toBe(true);
      expect(fe.details).toMatchObject({ awsCode: "IDPCommunicationError" });
    }
  });

  it("signs and parses sts:GetCallerIdentity probe responses", async () => {
    let capturedAuth = "";
    let capturedSessionToken = "";
    let capturedUrl = "";

    const identity = await getAwsCallerIdentity({
      region: "us-west-2",
      credentials: {
        accessKeyId: "ASIAEXAMPLE",
        secretAccessKey: "secret",
        sessionToken: "temp-token",
      },
      date: new Date("2026-12-18T07:00:00Z"),
      fetch: async (input, init) => {
        capturedUrl = String(input);
        const h = new Headers(init?.headers);
        capturedAuth = h.get("authorization") ?? "";
        capturedSessionToken = h.get("x-amz-security-token") ?? "";
        return new Response(
          `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
            <GetCallerIdentityResult>
              <Arn>arn:aws:sts::123456789012:assumed-role/flamingo-reader/flamingo</Arn>
              <UserId>AROAEXAMPLE:flamingo</UserId>
              <Account>123456789012</Account>
            </GetCallerIdentityResult>
          </GetCallerIdentityResponse>`,
          { status: 200 },
        );
      },
    });

    expect(capturedUrl).toBe("https://sts.us-west-2.amazonaws.com/");
    expect(capturedAuth).toContain("Credential=ASIAEXAMPLE/20261218/us-west-2/sts/aws4_request");
    expect(capturedSessionToken).toBe("temp-token");
    expect(identity).toEqual({
      account: "123456789012",
      arn: "arn:aws:sts::123456789012:assumed-role/flamingo-reader/flamingo",
      userId: "AROAEXAMPLE:flamingo",
    });
  });
});

describe("SSRF-safe AWS host validation and SigV4 target resolution", () => {
  it("resolves regional, dualstack, FIPS, S3 virtual-hosted, subservice, and global endpoints generically", () => {
    // Standard regional endpoints (including services outside any old hardcoded catalog)
    expect(validateAwsServiceHost("s3.us-west-2.amazonaws.com", "us-west-2")).toEqual({
      host: "s3.us-west-2.amazonaws.com",
      service: "s3",
      signingRegion: "us-west-2",
      partition: "aws",
    });
    expect(validateAwsServiceHost("logs.ap-southeast-1.amazonaws.com", "ap-southeast-1")).toEqual({
      host: "logs.ap-southeast-1.amazonaws.com",
      service: "logs",
      signingRegion: "ap-southeast-1",
      partition: "aws",
    });
    expect(validateAwsServiceHost("secretsmanager.eu-west-1.amazonaws.com", "us-east-1")).toEqual({
      host: "secretsmanager.eu-west-1.amazonaws.com",
      service: "secretsmanager",
      signingRegion: "eu-west-1",
      partition: "aws",
    });
    expect(validateAwsServiceHost("bedrock-runtime.us-east-1.amazonaws.com", "us-east-1")).toEqual({
      host: "bedrock-runtime.us-east-1.amazonaws.com",
      service: "bedrock",
      signingRegion: "us-east-1",
      partition: "aws",
    });
    expect(validateAwsServiceHost("api.ecr.us-west-2.amazonaws.com", "us-west-2")).toEqual({
      host: "api.ecr.us-west-2.amazonaws.com",
      service: "ecr",
      signingRegion: "us-west-2",
      partition: "aws",
    });

    // Dualstack & FIPS regional endpoints
    expect(validateAwsServiceHost("ec2-fips.us-east-1.amazonaws.com", "us-east-1")).toEqual({
      host: "ec2-fips.us-east-1.amazonaws.com",
      service: "ec2",
      signingRegion: "us-east-1",
      partition: "aws",
    });
    expect(validateAwsServiceHost("s3.dualstack.eu-west-1.amazonaws.com", "eu-west-1")).toEqual({
      host: "s3.dualstack.eu-west-1.amazonaws.com",
      service: "s3",
      signingRegion: "eu-west-1",
      partition: "aws",
    });
    expect(validateAwsServiceHost("ec2.dualstack.us-west-2.amazonaws.com", "us-west-2")).toEqual({
      host: "ec2.dualstack.us-west-2.amazonaws.com",
      service: "ec2",
      signingRegion: "us-west-2",
      partition: "aws",
    });

    // S3 virtual-hosted bucket endpoints (regional, dash-region, dualstack, legacy global)
    expect(validateAwsServiceHost("my-data-bucket.s3.us-west-2.amazonaws.com", "us-west-2")).toEqual({
      host: "my-data-bucket.s3.us-west-2.amazonaws.com",
      service: "s3",
      signingRegion: "us-west-2",
      partition: "aws",
    });
    expect(validateAwsServiceHost("my-bucket.s3-eu-west-1.amazonaws.com", "us-east-1")).toEqual({
      host: "my-bucket.s3-eu-west-1.amazonaws.com",
      service: "s3",
      signingRegion: "eu-west-1",
      partition: "aws",
    });
    expect(
      validateAwsServiceHost("my-bucket.s3.dualstack.eu-west-1.amazonaws.com", "eu-west-1"),
    ).toEqual({
      host: "my-bucket.s3.dualstack.eu-west-1.amazonaws.com",
      service: "s3",
      signingRegion: "eu-west-1",
      partition: "aws",
    });
    expect(validateAwsServiceHost("my-bucket.s3.amazonaws.com", "us-west-2")).toEqual({
      host: "my-bucket.s3.amazonaws.com",
      service: "s3",
      signingRegion: "us-west-2",
      partition: "aws",
    });

    // Global AWS services in commercial partition sign with us-east-1
    for (const [host, service] of [
      ["iam.amazonaws.com", "iam"],
      ["sts.amazonaws.com", "sts"],
      ["ce.us-east-1.amazonaws.com", "ce"],
      ["cloudfront.amazonaws.com", "cloudfront"],
      ["route53.amazonaws.com", "route53"],
      ["waf.amazonaws.com", "waf"],
      ["organizations.amazonaws.com", "organizations"],
      ["support.amazonaws.com", "support"],
      ["globalaccelerator.amazonaws.com", "globalaccelerator"],
      ["budgets.amazonaws.com", "budgets"],
    ] as const) {
      expect(validateAwsServiceHost(host, "eu-west-1")).toEqual({
        host,
        service,
        signingRegion: "us-east-1",
        partition: "aws",
      });
    }

    // GovCloud and China partitions
    expect(validateAwsServiceHost("s3.us-gov-west-1.amazonaws.com", "us-gov-west-1")).toEqual({
      host: "s3.us-gov-west-1.amazonaws.com",
      service: "s3",
      signingRegion: "us-gov-west-1",
      partition: "aws-us-gov",
    });
    expect(validateAwsServiceHost("iam.us-gov.amazonaws.com", "us-gov-east-1")).toEqual({
      host: "iam.us-gov.amazonaws.com",
      service: "iam",
      signingRegion: "us-gov-west-1",
      partition: "aws-us-gov",
    });
    expect(validateAwsServiceHost("s3.cn-north-1.amazonaws.com.cn", "cn-north-1")).toEqual({
      host: "s3.cn-north-1.amazonaws.com.cn",
      service: "s3",
      signingRegion: "cn-north-1",
      partition: "aws-cn",
    });
  });

  it("blocks cross-partition, SSRF, customer-controlled AWS DNS, and malformed hostnames", () => {
    const blocked: Array<[string, string]> = [
      // Cross-partition commercial vs GovCloud vs China
      ["s3.us-east-1.amazonaws.com", "us-gov-west-1"],
      ["iam.amazonaws.com", "us-gov-west-1"],
      ["my-bucket.s3.amazonaws.com", "us-gov-west-1"],
      ["ce.us-east-1.amazonaws.com", "us-gov-west-1"],
      ["s3.us-gov-west-1.amazonaws.com", "us-east-1"],
      ["iam.us-gov.amazonaws.com", "us-east-1"],
      ["s3.cn-north-1.amazonaws.com.cn", "us-east-1"],
      ["s3.us-east-1.amazonaws.com", "cn-north-1"],
      // Non-AWS SSRF host and lookalike suffix
      ["s3.us-east-1.amazonaws.com.evil.example", "us-east-1"],
      ["amazonaws.com", "us-east-1"],
      ["attacker.amazonaws.com", "us-east-1"],
      // Customer-controlled AWS hostnames (EC2, ELB, S3 website, arbitrary subdomains)
      ["ec2-1-2-3-4.compute-1.amazonaws.com", "us-east-1"],
      ["my-lb.us-east-1.elb.amazonaws.com", "us-east-1"],
      ["evil.ec2.us-east-1.amazonaws.com", "us-east-1"],
      ["my-bucket.s3-website-us-east-1.amazonaws.com", "us-east-1"],
      // Metadata IP / localhost / port smuggling / userinfo
      ["169.254.169.254", "us-east-1"],
      ["s3.us-east-1.amazonaws.com:443", "us-east-1"],
      ["user@s3.us-east-1.amazonaws.com", "us-east-1"],
      // IP-formatted S3 bucket name rejected
      ["169.254.169.254.s3.us-east-1.amazonaws.com", "us-east-1"],
    ];
    for (const [host, region] of blocked) {
      expect(() => validateAwsServiceHost(host, region), `${host} (${region})`).toThrowError(FlamingoError);
    }
  });

  it("maintains strict parity between @flamingo/protocol and @flamingo/core across valid and invalid hosts", () => {
    expect(validateAwsServiceHost).toBe(validateAwsServiceHostFromProtocol);

    const cases: Array<{ host: string; region: string; valid: boolean; validInAnyPartition?: boolean }> = [
      // Valid hosts across commercial, GovCloud, China, S3 variants, FIPS, dualstack, subservices, global
      { host: "s3.us-west-2.amazonaws.com", region: "us-west-2", valid: true },
      { host: "my-bucket.s3.us-west-2.amazonaws.com", region: "us-west-2", valid: true },
      { host: "my-bucket.s3-eu-west-1.amazonaws.com", region: "us-east-1", valid: true },
      { host: "my-bucket.s3.dualstack.eu-west-1.amazonaws.com", region: "eu-west-1", valid: true },
      { host: "my-bucket.s3.amazonaws.com", region: "us-west-2", valid: true },
      { host: "bedrock-runtime.us-east-1.amazonaws.com", region: "us-east-1", valid: true },
      { host: "api.ecr.us-west-2.amazonaws.com", region: "us-west-2", valid: true },
      { host: "ec2-fips.us-east-1.amazonaws.com", region: "us-east-1", valid: true },
      { host: "iam.amazonaws.com", region: "eu-west-1", valid: true },
      { host: "iam.us-gov.amazonaws.com", region: "us-gov-east-1", valid: true },
      { host: "s3.us-gov-west-1.amazonaws.com", region: "us-gov-west-1", valid: true },
      { host: "s3.cn-north-1.amazonaws.com.cn", region: "cn-north-1", valid: true },
      // Cross-partition (invalid for given connection region, though valid in its own partition)
      { host: "s3.us-east-1.amazonaws.com", region: "us-gov-west-1", valid: false, validInAnyPartition: true },
      { host: "iam.amazonaws.com", region: "us-gov-west-1", valid: false, validInAnyPartition: true },
      { host: "s3.us-gov-west-1.amazonaws.com", region: "us-east-1", valid: false, validInAnyPartition: true },
      { host: "s3.cn-north-1.amazonaws.com.cn", region: "us-east-1", valid: false, validInAnyPartition: true },
      // Globally invalid / SSRF / customer-controlled / malformed hosts
      { host: "s3.us-east-1.amazonaws.com.evil.example", region: "us-east-1", valid: false },
      { host: "amazonaws.com", region: "us-east-1", valid: false },
      { host: "attacker.amazonaws.com", region: "us-east-1", valid: false },
      { host: "ec2-1-2-3-4.compute-1.amazonaws.com", region: "us-east-1", valid: false },
      { host: "my-lb.us-east-1.elb.amazonaws.com", region: "us-east-1", valid: false },
      { host: "evil.ec2.us-east-1.amazonaws.com", region: "us-east-1", valid: false },
      { host: "my-bucket.s3-website-us-east-1.amazonaws.com", region: "us-east-1", valid: false },
      { host: "169.254.169.254", region: "us-east-1", valid: false },
      { host: "169.254.169.254.s3.us-east-1.amazonaws.com", region: "us-east-1", valid: false },
      { host: "s3.us-east-1.amazonaws.com:443", region: "us-east-1", valid: false },
      { host: " s3.us-east-1.amazonaws.com ", region: "us-east-1", valid: false },
    ];

    for (const { host, region, valid, validInAnyPartition } of cases) {
      const label = `${host} (${region})`;
      expect(isAllowedAwsOidcHost(host, region), label).toBe(valid);
      expect(classifyAwsServiceHost(host, region) !== null, label).toBe(valid);
      expect(isAwsServiceEndpointHost(host), label).toBe(validInAnyPartition ?? valid);
      if (valid) {
        expect(validateAwsServiceHost(host, region), label).toEqual(
          validateAwsServiceHostFromProtocol(host, region),
        );
      } else {
        expect(() => validateAwsServiceHost(host, region), label).toThrowError(FlamingoError);
        expect(() => validateAwsServiceHostFromProtocol(host, region), label).toThrowError(FlamingoError);
      }
    }
  });
});

describe("AWS IAM OIDC trust policy builder", () => {
  it("strips https:// and trailing slash from issuer for provider ARN and StringEquals keys", () => {
    const policy = buildAwsOidcTrustPolicy({
      issuer: "https://flamingo.semistrict.com/",
      subject: "org:org_abc:connection:conn_xyz",
      audience: "sts.amazonaws.com",
      accountId: "123456789012",
    });

    expect(policy).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: {
            Federated: "arn:aws:iam::123456789012:oidc-provider/flamingo.semistrict.com",
          },
          Action: "sts:AssumeRoleWithWebIdentity",
          Condition: {
            StringEquals: {
              "flamingo.semistrict.com:aud": "sts.amazonaws.com",
              "flamingo.semistrict.com:sub": "org:org_abc:connection:conn_xyz",
            },
          },
        },
      ],
    });
  });

  it("defaults audience and account placeholder, preserves issuer path, and rejects non-HTTPS issuers", () => {
    const policy = buildAwsOidcTrustPolicy({
      issuer: "https://auth.example.com/oidc/",
      subject: "org:org_1",
      partition: "aws-us-gov",
    });

    expect(policy.Statement[0].Principal.Federated).toBe(
      "arn:aws-us-gov:iam::<AWS_ACCOUNT_ID>:oidc-provider/auth.example.com/oidc",
    );
    expect(policy.Statement[0].Condition.StringEquals).toEqual({
      "auth.example.com/oidc:aud": "sts.amazonaws.com",
      "auth.example.com/oidc:sub": "org:org_1",
    });

    expect(() =>
      buildAwsOidcTrustPolicy({
        issuer: "http://flamingo.example.com",
        subject: "org:org_1",
      }),
    ).toThrowError(FlamingoError);
  });
});
