var definitions = require('./cast_channel').extensions.api.cast_channel;

var messages = [
  'CastMessage',
  'AuthChallenge',
  'AuthResponse',
  'AuthError',
  'DeviceAuthMessage'
];

messages.forEach(function(message) {
  var Message = definitions[message];

  module.exports[message] = {
    serialize: function(data) {
      return Message.encode(data).finish();
    },
    parse: function(data) {
      return Message.decode(data);
    }
  };
});
