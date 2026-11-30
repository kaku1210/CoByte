#import "CoByteSourceTextRun.h"
#import <React/RCTFabricComponentsPlugins.h>
#import "CoByteSourceTextRunComponentDescriptor.h"
#import <react/renderer/components/CoByteSourceTextSpec/Props.h>
#import <react/renderer/components/CoByteSourceTextSpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

@interface CoByteSourceTextRun () <RCTCoByteSourceTextRunViewProtocol>

@end

@implementation CoByteSourceTextRun {
  NSString *_text;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<
      CoByteSourceTextRunComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps =
        std::make_shared<const CoByteSourceTextRunProps>();
    _props = defaultProps;
  }
  return self;
}

- (void)updateProps:(Props::Shared const &)props
           oldProps:(Props::Shared const &)oldProps {
  const auto &oldViewProps =
      *std::static_pointer_cast<CoByteSourceTextRunProps const>(_props);
  const auto &newViewProps =
      *std::static_pointer_cast<CoByteSourceTextRunProps const>(props);

  if (newViewProps.text != oldViewProps.text) {
    NSString *text = [NSString stringWithUTF8String:newViewProps.text.c_str()];
    _text = text;
  }

  [super updateProps:props oldProps:oldProps];
}

+ (BOOL)shouldBeRecycled {
  return NO;
}

Class<RCTComponentViewProtocol> CoByteSourceTextRunCls(void) {
  return CoByteSourceTextRun.class;
}

@end
