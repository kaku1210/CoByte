#pragma once

#include <react/renderer/components/CoByteSourceTextSpec/EventEmitters.h>
#include <react/renderer/components/CoByteSourceTextSpec/Props.h>
#include <react/renderer/components/CoByteSourceTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char CoByteSourceTextRunComponentName[];

using CoByteSourceTextRunShadowNode =
    ConcreteViewShadowNode<CoByteSourceTextRunComponentName, CoByteSourceTextRunProps,
                           CoByteSourceTextRunEventEmitter, CoByteSourceTextRunState>;
} // namespace facebook::react
