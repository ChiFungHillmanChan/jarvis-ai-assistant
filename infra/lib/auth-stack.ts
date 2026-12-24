import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sm from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import * as path from 'path';

export interface AuthStackProps extends cdk.StackProps {
  envName: string;
  /** Where Cognito sends the browser after sign-out. */
  appDomain: string;
}

export class AuthStack extends cdk.Stack {
  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly dataKey: kms.Key;
  public readonly domain: cognito.UserPoolDomain;

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);

    const isProd = props.envName === 'prod';

    this.dataKey = new kms.Key(this, 'JarvisDataKey', {
      alias: `alias/jarvis/${props.envName}/data`,
      description: `Customer-managed CMK for JARVIS ${props.envName} envelope encryption`,
      enableKeyRotation: true,
      removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });

    // One account per verified email across password and Google sign-in.
    const accountLinkFn = new nodejs.NodejsFunction(this, 'AccountLinkFn', {
      functionName: `jarvis-${props.envName}-account-link`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/account-link/index.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(5),
      memorySize: 256,
      // 30 days, as the privacy policy promises. logRetention and not a logs.LogGroup: the function has run in
      // production, so its log group exists, and declaring one of the same name fails with "already exists".
      logRetention: logs.RetentionDays.ONE_MONTH,
      bundling: { minify: true, sourceMap: true },
    });

    this.userPool = new cognito.UserPool(this, 'JarvisUserPoolV2', {
      userPoolName: `jarvis-${props.envName}-users`,
      signInAliases: { email: true },
      // signInCaseSensitive and email.mutable can only change by replacing the pool. email must be
      // mutable because Google's identity provider maps onto this attribute, and Cognito fails
      // sign-in when a mapped immutable attribute changes. The id became JarvisUserPoolV2 on
      // 2026-09-18 to force replacement, since changing these properties alone is planned as in-place.
      signInCaseSensitive: false,
      selfSignUpEnabled: true,
      autoVerify: { email: true },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
      },
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { sms: false, otp: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      standardAttributes: {
        email: { required: true, mutable: true },
        givenName: { required: false, mutable: true },
      },
      customAttributes: {
        tier: new cognito.StringAttribute({ minLen: 1, maxLen: 20, mutable: true }),
        stripeCustomerId: new cognito.StringAttribute({ minLen: 1, maxLen: 64, mutable: true }),
      },
      lambdaTriggers: { preSignUp: accountLinkFn },
      removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      // Every account lives here. In prod Cognito itself refuses to delete the pool, from the console or the API.
      deletionProtection: isProd,
    });

    // A standalone Policy, not addToRolePolicy: the Function depends on its
    // role's DefaultPolicy but not on this Policy, so scoping the grant to
    // this pool's ARN (Policy -> Pool -> Function -> Role) has no cycle.
    new iam.Policy(this, 'AccountLinkPolicy', {
      roles: [accountLinkFn.role!],
      statements: [new iam.PolicyStatement({
        actions: ['cognito-idp:ListUsers', 'cognito-idp:AdminLinkProviderForUser'],
        resources: [this.userPool.userPoolArn],
      })],
    });

    const googleSecret = sm.Secret.fromSecretNameV2(this, 'GoogleLoginSecret', `jarvis/${props.envName}/google-login`);
    const google = new cognito.UserPoolIdentityProviderGoogle(this, 'Google', {
      userPool: this.userPool,
      // Not a secret, but kept next to the secret so both are rotated together
      // and neither is ever committed.
      clientId: googleSecret.secretValueFromJson('clientId').unsafeUnwrap(),
      clientSecretValue: googleSecret.secretValueFromJson('clientSecret'),
      scopes: ['openid', 'email', 'profile'],
      attributeMapping: {
        email: cognito.ProviderAttribute.GOOGLE_EMAIL,
        emailVerified: cognito.ProviderAttribute.GOOGLE_EMAIL_VERIFIED,
        givenName: cognito.ProviderAttribute.GOOGLE_GIVEN_NAME,
      },
    });

    // Must match LOOPBACK_PORTS in src-tauri/src/auth/cognito.rs exactly.
    const loopbackPorts = [47821, 47822, 47823];
    this.userPoolClient = this.userPool.addClient('JarvisAppClient', {
      userPoolClientName: `jarvis-${props.envName}-app`,
      authFlows: {
        // The desktop app signs in only through the hosted UI (authorization code + PKCE). SRP
        // would hand out tokens carrying aws.cognito.signin.user.admin.
        userSrp: false,
        userPassword: false,
        adminUserPassword: false,
        custom: false,
      },
      // Write attributes stay at Cognito's default: it refuses email_verified as a client write
      // attribute, and Google sign-in must store it for account linking. After sign-up, users can't
      // change attributes (UpdateUserAttributes needs the aws.cognito.signin.user.admin scope; SRP is
      // off and the OAuth scopes never include it). At sign-up, the pre-sign-up trigger refuses custom:*.
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      // A year. At 30 days every user was signed out 30 days after signing in, which is the day a trial ends.
      refreshTokenValidity: cdk.Duration.days(365),
      accessTokenValidity: cdk.Duration.hours(1),
      idTokenValidity: cdk.Duration.hours(1),
      supportedIdentityProviders: [
        cognito.UserPoolClientIdentityProvider.COGNITO,
        cognito.UserPoolClientIdentityProvider.GOOGLE,
      ],
      oAuth: {
        flows: { authorizationCodeGrant: true, implicitCodeGrant: false },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: loopbackPorts.map((port) => `http://127.0.0.1:${port}/callback`),
        logoutUrls: [`https://${props.appDomain}/`],
      },
    });
    this.userPoolClient.node.addDependency(google);

    this.domain = this.userPool.addDomain('JarvisDomain', {
      cognitoDomain: { domainPrefix: `jarvis-automation-${props.envName}` },
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });
    // Managed login (v2) renders nothing for a client without a branding style.
    new cognito.CfnManagedLoginBranding(this, 'JarvisLoginBranding', {
      userPoolId: this.userPool.userPoolId,
      clientId: this.userPoolClient.userPoolClientId,
      useCognitoProvidedValues: true,
    });

    new cdk.CfnOutput(this, 'UserPoolId', {
      value: this.userPool.userPoolId,
      exportName: `Jarvis-${props.envName}-UserPoolId`,
    });
    new cdk.CfnOutput(this, 'UserPoolClientId', {
      value: this.userPoolClient.userPoolClientId,
      exportName: `Jarvis-${props.envName}-UserPoolClientId`,
    });
    new cdk.CfnOutput(this, 'DataKeyArn', {
      value: this.dataKey.keyArn,
      exportName: `Jarvis-${props.envName}-DataKeyArn`,
    });
    new cdk.CfnOutput(this, 'UserPoolDomainUrl', {
      value: this.domain.baseUrl(),
      exportName: `Jarvis-${props.envName}-UserPoolDomainUrl`,
    });
    new cdk.CfnOutput(this, 'UserPoolArn', {
      value: this.userPool.userPoolArn,
      exportName: `Jarvis-${props.envName}-UserPoolArn`,
    });
  }
}
