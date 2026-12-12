#import <CommonCrypto/CommonDigest.h>
#import <Foundation/Foundation.h>
#import <Security/Security.h>

// codesign requires a keychain identity. This Security.framework SPI accepts an in-memory identity.
typedef struct __SecCodeSigner *SecCodeSignerRef;
extern const CFStringRef kSecCodeSignerIdentity;
extern const CFStringRef kSecCodeSignerRequireTimestamp;
extern OSStatus SecCodeSignerCreate(CFDictionaryRef, SecCSFlags, SecCodeSignerRef *);
extern OSStatus SecCodeSignerAddSignatureWithErrors(SecCodeSignerRef, SecStaticCodeRef,
                                                   SecCSFlags, CFErrorRef *);

static NSString *const expectedFingerprint = @"C7AEA8D6F678AF940F4362A4DA84E58CC5FF8804B8AD76DF95234CA3E96DDDA2";

static void fail(NSString *message) __attribute__((noreturn));
static void fail(NSString *message) {
  fprintf(stderr, "sign-mac: %s\n", message.UTF8String);
  exit(1);
}

static void check(OSStatus status, NSString *step) {
  if (status != errSecSuccess) {
    NSString *message = CFBridgingRelease(SecCopyErrorMessageString(status, NULL));
    fail([NSString stringWithFormat:@"%@: %@ (%d)", step, message, (int)status]);
  }
}

static void checkFingerprint(SecCertificateRef certificate, NSString *step) {
  if (!certificate) fail([step stringByAppendingString:@": no leaf certificate"]);
  NSData *der = CFBridgingRelease(SecCertificateCopyData(certificate));
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(der.bytes, (CC_LONG)der.length, digest);
  NSMutableString *fingerprint = [NSMutableString string];
  for (size_t i = 0; i < sizeof(digest); i++) [fingerprint appendFormat:@"%02X", digest[i]];
  if (![fingerprint isEqualToString:expectedFingerprint]) {
    fail([NSString stringWithFormat:@"%@: leaf SHA-256 %@ does not match pinned %@",
          step, fingerprint, expectedFingerprint]);
  }
}

API_AVAILABLE(macos(15.0))
static SecIdentityRef loadIdentity(const char *p12Path, const char *passwordPath) {
  NSData *p12 = [NSData dataWithContentsOfFile:@(p12Path)];
  NSString *password = [NSString stringWithContentsOfFile:@(passwordPath) encoding:NSUTF8StringEncoding error:NULL];
  if (!p12 || !password) fail(@"cannot read PKCS#12 or UTF-8 password file");

  NSDictionary *options = @{
    (__bridge NSString *)kSecImportExportPassphrase: password,
    (__bridge NSString *)kSecImportToMemoryOnly: @YES,
  };
  CFArrayRef imported = NULL;
  check(SecPKCS12Import((__bridge CFDataRef)p12, (__bridge CFDictionaryRef)options, &imported),
        @"import PKCS#12 in memory");
  NSArray *items = CFBridgingRelease(imported);
  if (items.count != 1) fail(@"PKCS#12 must contain exactly one signing identity");
  SecIdentityRef identity = (__bridge SecIdentityRef)items.firstObject[(__bridge NSString *)kSecImportItemIdentity];
  if (!identity) fail(@"PKCS#12 contains no signing identity");

  SecCertificateRef leaf = NULL;
  check(SecIdentityCopyCertificate(identity, &leaf), @"read PKCS#12 leaf certificate");
  checkFingerprint(leaf, @"PKCS#12 identity");
  SecKeyRef key = NULL;
  check(SecIdentityCopyPrivateKey(identity, &key), @"read PKCS#12 private key");
  SecIdentityRef matched = SecIdentityCreate(NULL, leaf, key);
  CFRelease(leaf);
  CFRelease(key);
  if (!matched) fail(@"PKCS#12 private key does not match the pinned leaf");
  return matched;
}

static void signPath(SecCodeSignerRef signer, NSString *path) {
  NSURL *url = [NSURL fileURLWithPath:path];
  SecStaticCodeRef code = NULL;
  check(SecStaticCodeCreateWithPath((__bridge CFURLRef)url, kSecCSDefaultFlags, &code), path);
  CFErrorRef error = NULL;
  OSStatus status = SecCodeSignerAddSignatureWithErrors(signer, code, kSecCSDefaultFlags, &error);
  NSString *step = error ? [NSString stringWithFormat:@"sign %@: %@", path, CFBridgingRelease(error)] : path;
  check(status, step);
  CFRelease(code);

  check(SecStaticCodeCreateWithPath((__bridge CFURLRef)url, kSecCSDefaultFlags, &code), path);
  CFDictionaryRef signingInfo = NULL;
  check(SecCodeCopySigningInformation(code, kSecCSSigningInformation, &signingInfo), path);
  NSDictionary *info = CFBridgingRelease(signingInfo);
  NSArray *certificates = info[(__bridge NSString *)kSecCodeInfoCertificates];
  checkFingerprint((__bridge SecCertificateRef)certificates.firstObject, path);
  CFRelease(code);
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc < 4) fail(@"expected PKCS#12, password file and signing paths");
    SecIdentityRef identity;
    if (@available(macOS 15.0, *)) {
      identity = loadIdentity(argv[1], argv[2]);
    } else {
      fail(@"macOS 15 or later is required for memory-only signing input");
    }
    NSDictionary *options = @{
      (__bridge NSString *)kSecCodeSignerIdentity: (__bridge id)identity,
      (__bridge NSString *)kSecCodeSignerRequireTimestamp: @NO,
    };
    SecCodeSignerRef signer = NULL;
    check(SecCodeSignerCreate((__bridge CFDictionaryRef)options, kSecCSDefaultFlags, &signer),
          @"create signer");
    for (int i = 3; i < argc; i++) {
      @autoreleasepool { signPath(signer, @(argv[i])); }
    }
    CFRelease(signer);
    CFRelease(identity);
    printf("Verified embedded leaf SHA-256 %s\n", expectedFingerprint.UTF8String);
  }
  return 0;
}
