#import <React/RCTUIManager.h>
#import <React/RCTViewManager.h>

@interface CoByteSourceTextManager : RCTViewManager
@end

@implementation CoByteSourceTextManager

RCT_EXPORT_MODULE(CoByteSourceText)

- (UIView *)view {
  return [[UIView alloc] init];
}

@end

@interface CoByteSourceTextRunManager : RCTViewManager
@end

@implementation CoByteSourceTextRunManager

RCT_EXPORT_MODULE(CoByteSourceTextRun)

- (UIView *)view {
  return nil;
}

@end
