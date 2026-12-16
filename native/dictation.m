#import <Foundation/Foundation.h>
#import <AVFoundation/AVFoundation.h>
#import <Speech/Speech.h>
#include <unistd.h>

static AVAudioEngine *engine;
static SFSpeechAudioBufferRecognitionRequest *request;
static SFSpeechRecognitionTask *task;
static SFSpeechRecognizer *recognizer;
static BOOL stopping = NO;
static void emit(NSDictionary *event) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:event options:0 error:nil];
    [[NSFileHandle fileHandleWithStandardOutput] writeData:data];
    [[NSFileHandle fileHandleWithStandardOutput] writeData:[@"\n" dataUsingEncoding:NSUTF8StringEncoding]];
}
static void finish(NSString *error) {
    if (engine.isRunning) { [engine stop]; [engine.inputNode removeTapOnBus:0]; }
    if (error) emit(@{@"type": @"error", @"message": error});
    emit(@{@"type": @"end"});
    exit(error ? 1 : 0);
}
static void stop(void) {
    if (stopping) return;
    stopping = YES;
    if (!request) finish(nil);
    if (engine.isRunning) { [engine stop]; [engine.inputNode removeTapOnBus:0]; }
    [request endAudio];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ finish(nil); });
}
int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSString *locale = argc > 1 ? @(argv[1]) : @"fr-FR";
        // EOF also stops capture when Orbit closes or its renderer disappears.
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
            char buffer[16];
            (void)read(STDIN_FILENO, buffer, sizeof(buffer));
            dispatch_async(dispatch_get_main_queue(), ^{ stop(); });
        });
        [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (status != SFSpeechRecognizerAuthorizationStatusAuthorized)
                    finish(@"Autorisez la reconnaissance vocale dans Réglages Système > Confidentialité et sécurité.");
                [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
                    dispatch_async(dispatch_get_main_queue(), ^{
                        if (!granted) finish(@"Autorisez le microphone dans Réglages Système > Confidentialité et sécurité.");
                        recognizer = [[SFSpeechRecognizer alloc] initWithLocale:[NSLocale localeWithLocaleIdentifier:locale]];
                        if (!recognizer || !recognizer.isAvailable || !recognizer.supportsOnDeviceRecognition)
                            finish(@"La dictée locale est indisponible pour cette langue. Activez Dictée et téléchargez cette langue dans Réglages Système > Clavier.");
                        engine = [AVAudioEngine new];
                        request = [SFSpeechAudioBufferRecognitionRequest new];
                        request.shouldReportPartialResults = YES;
                        request.requiresOnDeviceRecognition = YES;
                        request.taskHint = SFSpeechRecognitionTaskHintDictation;
                        AVAudioInputNode *input = engine.inputNode;
                        AVAudioFormat *format = [input outputFormatForBus:0];
                        if (format.sampleRate == 0 || format.channelCount == 0) finish(@"Aucun microphone disponible.");
                        [input installTapOnBus:0 bufferSize:1024 format:format block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) { [request appendAudioPCMBuffer:buffer]; }];
                        task = [recognizer recognitionTaskWithRequest:request resultHandler:^(SFSpeechRecognitionResult *result, NSError *error) {
                            if (result) emit(@{@"type": @"text", @"text": result.bestTranscription.formattedString});
                            if (result.isFinal || error) finish(error && !stopping ? error.localizedDescription : nil);
                        }];
                        NSError *error = nil;
                        [engine prepare];
                        if (![engine startAndReturnError:&error]) finish(error.localizedDescription);
                        emit(@{@"type": @"listening"});
                        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ stop(); });
                    });
                }];
            });
        }];
        [[NSRunLoop mainRunLoop] run];
    }
    return 0;
}
